//! Downloads, verifies, extracts, and installs the matching `navidog` CLI binary
//! from GitHub Releases into a user-writable bin directory.

use std::fs;
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use flate2::read::GzDecoder;
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tar::Archive;
use uuid::Uuid;
use zip::ZipArchive;

const GITHUB_REPO: &str = "xhofe/navidog";
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(120);

/// Detected status of the local `navidog` CLI binary and default install directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct CliStatus {
    pub path: Option<String>,
    pub version: Option<String>,
    pub in_path: bool,
    pub install_dir: String,
}

/// Result returned after downloading and installing the `navidog` CLI binary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct CliInstallResult {
    pub path: String,
    pub version: String,
    pub in_path: bool,
    pub install_dir: String,
}

pub fn cli_exe_name() -> &'static str {
    if cfg!(windows) {
        "navidog.exe"
    } else {
        "navidog"
    }
}

/// Returns the default user-writable directory for installing the `navidog` CLI binary.
pub fn default_install_dir() -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        dirs::data_local_dir()
            .map(|d| d.join("Navidog").join("bin"))
            .ok_or_else(|| "unable to resolve %LOCALAPPDATA% directory".to_owned())
    }
    #[cfg(not(windows))]
    {
        dirs::home_dir()
            .map(|h| h.join(".local").join("bin"))
            .ok_or_else(|| "unable to resolve user home directory".to_owned())
    }
}

/// Returns true if `dir` is currently listed on the process `PATH`.
pub fn is_dir_on_path(dir: &Path) -> bool {
    let Some(path_var) = std::env::var_os("PATH") else {
        return false;
    };
    let canonical_target = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    std::env::split_paths(&path_var).any(|entry| {
        if entry == dir {
            return true;
        }
        fs::canonicalize(&entry)
            .map(|c| c == canonical_target)
            .unwrap_or(false)
    })
}

/// Maps an app version string (e.g. `0.2.3` or `0.1.0-nightly.202612241200.abc1234`)
/// to its GitHub Release tag (`v0.2.3` or `nightly`).
pub fn release_tag_for_version(app_version: &str) -> String {
    let normalized = app_version.trim().trim_start_matches('v');
    if normalized.contains("-nightly.") {
        "nightly".to_owned()
    } else {
        format!("v{normalized}")
    }
}

/// Maps `(os, arch)` to the release archive platform label and archive extension.
pub fn platform_target_label(os: &str, arch: &str) -> Result<(&'static str, &'static str), String> {
    match (os, arch) {
        ("macos", "aarch64") => Ok(("macos-aarch64", "tar.gz")),
        ("macos", "x86_64") => Ok(("macos-x86_64", "tar.gz")),
        ("linux", "x86_64") => Ok(("linux-x86_64", "tar.gz")),
        ("windows", "x86_64") => Ok(("windows-x86_64", "zip")),
        _ => Err(format!(
            "pre-built Navidog CLI archives are not published for {os}/{arch}"
        )),
    }
}

/// Builds the GitHub Release asset name and download URLs for the matching CLI version.
pub fn release_asset_urls(
    app_version: &str,
    os: &str,
    arch: &str,
) -> Result<(String, String, String, String), String> {
    let ver = app_version.trim().trim_start_matches('v');
    if ver.is_empty() {
        return Err("application version is empty".to_owned());
    }
    let tag = release_tag_for_version(ver);
    let (label, ext) = platform_target_label(os, arch)?;
    let asset_name = format!("navidog-cli-{ver}-{label}.{ext}");
    let base = format!("https://github.com/{GITHUB_REPO}/releases/download/{tag}");
    let archive_url = format!("{base}/{asset_name}");
    let checksums_url = format!("{base}/CLI-SHA256SUMS");
    Ok((tag, asset_name, archive_url, checksums_url))
}

/// Parses a `sha256sum`-formatted file and returns the expected hex digest for `asset_name`.
pub fn parse_sha256sum_entry(checksums_text: &str, asset_name: &str) -> Option<String> {
    for raw_line in checksums_text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let hash = parts.next()?;
        let file = parts.next()?;
        let normalized_file = file.trim_start_matches('*').trim_start_matches("./");
        let basename = Path::new(normalized_file)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(normalized_file);
        if normalized_file == asset_name || basename == asset_name {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

/// Verifies `bytes` against an expected lowercase/uppercase hex SHA-256 digest.
pub fn verify_sha256(bytes: &[u8], expected_hex: &str) -> Result<(), String> {
    let actual = hex::encode(Sha256::digest(bytes));
    let expected = expected_hex.trim().to_ascii_lowercase();
    if actual != expected {
        return Err(format!(
            "CLI archive SHA-256 mismatch (expected {expected}, got {actual})"
        ));
    }
    Ok(())
}

/// Extracts `exe_name` from a `.tar.gz` CLI release archive.
pub fn extract_cli_from_tar_gz(archive_bytes: &[u8], exe_name: &str) -> Result<Vec<u8>, String> {
    let decoder = GzDecoder::new(Cursor::new(archive_bytes));
    let mut archive = Archive::new(decoder);
    let entries = archive
        .entries()
        .map_err(|e| format!("failed to read tar.gz entries: {e}"))?;

    for entry in entries {
        let mut entry = entry.map_err(|e| format!("corrupt tar.gz entry: {e}"))?;
        if !entry.header().entry_type().is_file() {
            continue;
        }
        let path = entry
            .path()
            .map_err(|e| format!("invalid tar.gz entry path: {e}"))?;
        if path.file_name().and_then(|n| n.to_str()) == Some(exe_name) {
            let mut buf = Vec::new();
            entry
                .read_to_end(&mut buf)
                .map_err(|e| format!("failed to extract {exe_name} from tar.gz: {e}"))?;
            if buf.is_empty() {
                return Err(format!("extracted {exe_name} binary is empty"));
            }
            return Ok(buf);
        }
    }

    Err(format!("archive does not contain `{exe_name}`"))
}

/// Extracts `exe_name` from a `.zip` CLI release archive.
pub fn extract_cli_from_zip(archive_bytes: &[u8], exe_name: &str) -> Result<Vec<u8>, String> {
    let mut archive = ZipArchive::new(Cursor::new(archive_bytes))
        .map_err(|e| format!("failed to open zip archive: {e}"))?;

    for idx in 0..archive.len() {
        let mut entry = archive
            .by_index(idx)
            .map_err(|e| format!("corrupt zip entry: {e}"))?;
        if entry.is_dir() {
            continue;
        }
        let name = entry.name().to_owned();
        if Path::new(&name).file_name().and_then(|n| n.to_str()) == Some(exe_name) {
            let mut buf = Vec::new();
            entry
                .read_to_end(&mut buf)
                .map_err(|e| format!("failed to extract {exe_name} from zip: {e}"))?;
            if buf.is_empty() {
                return Err(format!("extracted {exe_name} binary is empty"));
            }
            return Ok(buf);
        }
    }

    Err(format!("archive does not contain `{exe_name}`"))
}

/// Writes the extracted binary to a temporary sibling file, marks it executable on Unix,
/// and atomically replaces `<dest_dir>/<exe_name>`.
pub fn write_binary_atomically(
    dest_dir: &Path,
    exe_name: &str,
    binary_bytes: &[u8],
) -> Result<PathBuf, String> {
    fs::create_dir_all(dest_dir)
        .map_err(|e| format!("failed to create install directory {}: {e}", dest_dir.display()))?;

    let tmp_path = dest_dir.join(format!(".{exe_name}.{}.tmp", Uuid::new_v4()));
    let final_path = dest_dir.join(exe_name);

    let write_res = (|| -> Result<(), String> {
        let mut file = fs::File::create(&tmp_path)
            .map_err(|e| format!("failed to create {}: {e}", tmp_path.display()))?;
        file.write_all(binary_bytes)
            .map_err(|e| format!("failed to write {}: {e}", tmp_path.display()))?;
        file.sync_all()
            .map_err(|e| format!("failed to flush {}: {e}", tmp_path.display()))?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o755))
                .map_err(|e| format!("failed to chmod {}: {e}", tmp_path.display()))?;
        }
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    #[cfg(windows)]
    if final_path.exists() {
        let _ = fs::remove_file(&final_path);
    }

    if let Err(err) = fs::rename(&tmp_path, &final_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "failed to install CLI binary to {}: {err}",
            final_path.display()
        ));
    }

    Ok(final_path)
}

/// Invokes `<path> --version` and parses the reported semantic version string.
pub fn probe_cli_version(path: &Path) -> Option<String> {
    let output = Command::new(path).arg("--version").output().ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let first_line = stdout.lines().next()?.trim();
    if first_line.is_empty() {
        return None;
    }
    let ver = first_line
        .strip_prefix("navidog ")
        .or_else(|| first_line.strip_prefix("navidog.exe "))
        .unwrap_or(first_line)
        .trim();
    if ver.is_empty() {
        None
    } else {
        Some(ver.to_owned())
    }
}

/// Builds the current `CliStatus` from a detected binary path (if any).
pub fn build_cli_status(detected_path: Option<String>) -> CliStatus {
    let install_dir_path = default_install_dir().ok();
    let install_dir = install_dir_path
        .as_ref()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();

    let (version, in_path) = match detected_path.as_deref() {
        Some(p) => {
            let pb = Path::new(p);
            let ver = probe_cli_version(pb);
            let dir_on_path = pb.parent().map(is_dir_on_path).unwrap_or(false);
            (ver, dir_on_path)
        }
        None => {
            let dir_on_path = install_dir_path
                .as_deref()
                .map(is_dir_on_path)
                .unwrap_or(false);
            (None, dir_on_path)
        }
    };

    CliStatus {
        path: detected_path,
        version,
        in_path,
        install_dir,
    }
}

/// Downloads the GitHub Release CLI archive matching `app_version`, verifies SHA-256,
/// extracts the binary, and installs it into the default user bin directory.
pub async fn install_cli_from_github(app_version: &str) -> Result<CliInstallResult, String> {
    let started = Instant::now();
    let (tag, asset_name, archive_url, checksums_url) =
        release_asset_urls(app_version, std::env::consts::OS, std::env::consts::ARCH)?;
    let install_dir = default_install_dir()?;

    tracing::info!(
        app_version = %app_version,
        release_tag = %tag,
        asset = %asset_name,
        install_dir = %install_dir.display(),
        "starting Navidog CLI installation from GitHub"
    );
    tracing::debug!(
        archive_url = %archive_url,
        checksums_url = %checksums_url,
        "resolved GitHub CLI release URLs"
    );

    let client = reqwest::Client::builder()
        .user_agent(format!("Navidog/{}", app_version.trim()))
        .timeout(DOWNLOAD_TIMEOUT)
        .build()
        .map_err(|e| format!("failed to initialize HTTP client: {e}"))?;

    let download_start = Instant::now();
    let resp = client
        .get(&archive_url)
        .send()
        .await
        .map_err(|e| format!("failed to download {archive_url}: {e}"))?;

    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        if tag == "nightly" {
            return Err(format!(
                "CLI archive `{asset_name}` was not found on the `nightly` release (a newer nightly build may have replaced it). Please update Navidog to the latest nightly build first."
            ));
        }
        return Err(format!(
            "CLI archive `{asset_name}` was not found on GitHub Release `{tag}` (this version may not be published yet)."
        ));
    }
    if !resp.status().is_success() {
        return Err(format!(
            "GitHub returned HTTP {} while downloading `{asset_name}`",
            resp.status()
        ));
    }

    let archive_bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("failed to read downloaded CLI archive: {e}"))?;
    let download_ms = download_start.elapsed().as_millis() as u64;

    // Fetch and verify SHA-256 checksum when CLI-SHA256SUMS is published on the release.
    let mut sha256_verified = false;
    match client.get(&checksums_url).send().await {
        Ok(sum_resp) if sum_resp.status().is_success() => {
            if let Ok(text) = sum_resp.text().await {
                if let Some(expected_hash) = parse_sha256sum_entry(&text, &asset_name) {
                    verify_sha256(&archive_bytes, &expected_hash)?;
                    sha256_verified = true;
                }
            }
        }
        Ok(sum_resp) => {
            tracing::debug!(
                status = %sum_resp.status(),
                "CLI-SHA256SUMS unavailable; skipping checksum verification"
            );
        }
        Err(err) => {
            tracing::debug!(
                error = %err,
                "failed to fetch CLI-SHA256SUMS; skipping checksum verification"
            );
        }
    }

    let exe_name = cli_exe_name();
    let binary_bytes = if asset_name.ends_with(".zip") {
        extract_cli_from_zip(&archive_bytes, exe_name)?
    } else {
        extract_cli_from_tar_gz(&archive_bytes, exe_name)?
    };

    let installed_path = write_binary_atomically(&install_dir, exe_name, &binary_bytes)?;
    let detected_version = probe_cli_version(&installed_path)
        .unwrap_or_else(|| app_version.trim().trim_start_matches('v').to_owned());
    let in_path = is_dir_on_path(&install_dir);

    tracing::info!(
        path = %installed_path.display(),
        version = %detected_version,
        in_path,
        sha256_verified,
        elapsed_ms = started.elapsed().as_millis() as u64,
        "installed Navidog CLI"
    );
    tracing::debug!(
        archive_bytes = archive_bytes.len(),
        binary_bytes = binary_bytes.len(),
        download_ms,
        "CLI installation phase details"
    );

    Ok(CliInstallResult {
        path: installed_path.to_string_lossy().into_owned(),
        version: detected_version,
        in_path,
        install_dir: install_dir.to_string_lossy().into_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::Compression;
    use flate2::write::GzEncoder;

    #[test]
    fn resolves_release_tags_and_asset_urls() {
        let (tag, name, url, sums) =
            release_asset_urls("0.2.3", "macos", "aarch64").expect("stable macos");
        assert_eq!(tag, "v0.2.3");
        assert_eq!(name, "navidog-cli-0.2.3-macos-aarch64.tar.gz");
        assert_eq!(
            url,
            "https://github.com/xhofe/navidog/releases/download/v0.2.3/navidog-cli-0.2.3-macos-aarch64.tar.gz"
        );
        assert_eq!(
            sums,
            "https://github.com/xhofe/navidog/releases/download/v0.2.3/CLI-SHA256SUMS"
        );

        let (n_tag, n_name, n_url, _) = release_asset_urls(
            "0.1.0-nightly.202612241200.abc1234",
            "windows",
            "x86_64",
        )
        .expect("nightly windows");
        assert_eq!(n_tag, "nightly");
        assert_eq!(
            n_name,
            "navidog-cli-0.1.0-nightly.202612241200.abc1234-windows-x86_64.zip"
        );
        assert!(n_url.contains("/releases/download/nightly/"));
    }

    #[test]
    fn parses_and_verifies_sha256sums() {
        let payload = b"navidog-binary-fixture";
        let digest = hex::encode(Sha256::digest(payload));
        let sums = format!(
            "0000000000000000000000000000000000000000000000000000000000000000  other.tar.gz\n{digest}  navidog-cli-0.2.3-macos-aarch64.tar.gz\n"
        );
        let found = parse_sha256sum_entry(&sums, "navidog-cli-0.2.3-macos-aarch64.tar.gz")
            .expect("matching entry");
        assert_eq!(found, digest);
        verify_sha256(payload, &found).expect("checksum matches");
        assert!(verify_sha256(b"tampered", &found).is_err());
    }

    #[test]
    fn extracts_tar_gz_and_zip_and_installs_atomically() {
        let fixture = b"#!/bin/sh\necho navidog 0.2.3\n";

        // Build an in-memory .tar.gz archive
        let mut tar_gz = Vec::new();
        {
            let encoder = GzEncoder::new(&mut tar_gz, Compression::default());
            let mut builder = tar::Builder::new(encoder);
            let mut header = tar::Header::new_gnu();
            header.set_size(fixture.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            builder
                .append_data(&mut header, "navidog", &fixture[..])
                .unwrap();
            let encoder = builder.into_inner().unwrap();
            encoder.finish().unwrap();
        }
        let extracted_tar = extract_cli_from_tar_gz(&tar_gz, "navidog").unwrap();
        assert_eq!(extracted_tar, fixture);

        // Build an in-memory .zip archive
        let mut zip_buf = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut zip_buf);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            writer.start_file("navidog.exe", opts).unwrap();
            writer.write_all(fixture).unwrap();
            writer.finish().unwrap();
        }
        let extracted_zip = extract_cli_from_zip(zip_buf.get_ref(), "navidog.exe").unwrap();
        assert_eq!(extracted_zip, fixture);

        // Atomic install into a temporary directory
        let tmp_dir = std::env::temp_dir().join(format!("navidog-cli-install-{}", Uuid::new_v4()));
        let installed = write_binary_atomically(&tmp_dir, "navidog", &extracted_tar).unwrap();
        assert_eq!(fs::read(&installed).unwrap(), fixture);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&installed).unwrap().permissions().mode();
            assert_eq!(mode & 0o111, 0o111);
            assert_eq!(probe_cli_version(&installed).as_deref(), Some("0.2.3"));
        }

        let _ = fs::remove_dir_all(&tmp_dir);
    }
}
