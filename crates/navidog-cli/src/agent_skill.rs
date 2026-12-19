use std::fs;
use std::path::{Path, PathBuf};

use navidog_mcp::{AppResult, McpAppError};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const EMBEDDED_SKILL_MD: &str = include_str!("../assets/SKILL.md");
const SKILL_DIR_NAME: &str = "navidog";
const SKILL_FILE_NAME: &str = "SKILL.md";
const MANIFEST_FILE_NAME: &str = ".navidog-managed.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManagedSkillManifest {
    version: String,
    sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSkillStatus {
    pub installed: bool,
    pub managed: bool,
    pub up_to_date: bool,
    pub modified: bool,
    pub cli_version: String,
    pub installed_version: Option<String>,
    pub skills_root: String,
    pub skill_dir: String,
    pub skill_file: String,
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn resolve_skills_root(explicit: Option<&Path>) -> AppResult<PathBuf> {
    if let Some(dir) = explicit {
        return Ok(dir.to_path_buf());
    }
    let home = dirs::home_dir().ok_or_else(|| {
        McpAppError::new(
            "HOME_NOT_FOUND",
            "unable to determine user home directory; pass --skills-dir explicitly",
        )
    })?;
    Ok(home.join(".agents").join("skills"))
}

fn reject_if_symlink(path: &Path) -> AppResult<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => Err(McpAppError::new(
            "SKILL_PATH_UNSAFE",
            format!("refusing to operate on symlinked skill path '{}'", path.display()),
        )),
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(McpAppError::new(
            "SKILL_READ_FAILED",
            format!("failed to inspect '{}': {err}", path.display()),
        )),
    }
}

pub fn status(skills_dir_override: Option<&Path>) -> AppResult<AgentSkillStatus> {
    let root = resolve_skills_root(skills_dir_override)?;
    let skill_dir = root.join(SKILL_DIR_NAME);
    let skill_file = skill_dir.join(SKILL_FILE_NAME);
    let manifest_file = skill_dir.join(MANIFEST_FILE_NAME);

    reject_if_symlink(&root)?;
    reject_if_symlink(&skill_dir)?;
    reject_if_symlink(&skill_file)?;
    reject_if_symlink(&manifest_file)?;

    let cli_version = env!("CARGO_PKG_VERSION").to_owned();
    let expected_hash = sha256_hex(EMBEDDED_SKILL_MD.as_bytes());

    if !skill_file.exists() {
        return Ok(AgentSkillStatus {
            installed: false,
            managed: false,
            up_to_date: false,
            modified: false,
            cli_version,
            installed_version: None,
            skills_root: root.display().to_string(),
            skill_dir: skill_dir.display().to_string(),
            skill_file: skill_file.display().to_string(),
        });
    }

    let current_bytes = fs::read(&skill_file).map_err(|e| {
        McpAppError::new(
            "SKILL_READ_FAILED",
            format!("failed to read '{}': {e}", skill_file.display()),
        )
    })?;
    let current_hash = sha256_hex(&current_bytes);

    let manifest: Option<ManagedSkillManifest> = if manifest_file.exists() {
        let raw = fs::read_to_string(&manifest_file).map_err(|e| {
            McpAppError::new(
                "SKILL_READ_FAILED",
                format!("failed to read '{}': {e}", manifest_file.display()),
            )
        })?;
        serde_json::from_str(&raw).ok()
    } else {
        None
    };

    let (managed, modified, installed_version) = match manifest {
        Some(m) => {
            let dirty = m.sha256 != current_hash;
            (true, dirty, Some(m.version))
        }
        None => (false, true, None),
    };

    let up_to_date = managed && !modified && current_hash == expected_hash;

    Ok(AgentSkillStatus {
        installed: true,
        managed,
        up_to_date,
        modified,
        cli_version,
        installed_version,
        skills_root: root.display().to_string(),
        skill_dir: skill_dir.display().to_string(),
        skill_file: skill_file.display().to_string(),
    })
}

pub fn setup(skills_dir_override: Option<&Path>, force: bool) -> AppResult<AgentSkillStatus> {
    let st = status(skills_dir_override)?;
    if st.installed && (!st.managed || st.modified) && !force {
        return Err(McpAppError::new(
            "SKILL_MODIFIED",
            format!(
                "existing skill at '{}' is unmanaged or locally modified; pass --force to overwrite",
                st.skill_file
            ),
        ));
    }

    let skill_dir = PathBuf::from(&st.skill_dir);
    let skill_file = PathBuf::from(&st.skill_file);
    let manifest_file = skill_dir.join(MANIFEST_FILE_NAME);

    fs::create_dir_all(&skill_dir).map_err(|e| {
        McpAppError::new(
            "SKILL_WRITE_FAILED",
            format!("failed to create '{}': {e}", skill_dir.display()),
        )
    })?;

    fs::write(&skill_file, EMBEDDED_SKILL_MD.as_bytes()).map_err(|e| {
        McpAppError::new(
            "SKILL_WRITE_FAILED",
            format!("failed to write '{}': {e}", skill_file.display()),
        )
    })?;

    let manifest = ManagedSkillManifest {
        version: env!("CARGO_PKG_VERSION").to_owned(),
        sha256: sha256_hex(EMBEDDED_SKILL_MD.as_bytes()),
    };
    let manifest_json = serde_json::to_string_pretty(&manifest).map_err(|e| {
        McpAppError::new(
            "SKILL_WRITE_FAILED",
            format!("failed to serialize skill manifest: {e}"),
        )
    })?;
    fs::write(&manifest_file, manifest_json).map_err(|e| {
        McpAppError::new(
            "SKILL_WRITE_FAILED",
            format!("failed to write '{}': {e}", manifest_file.display()),
        )
    })?;

    status(skills_dir_override)
}
