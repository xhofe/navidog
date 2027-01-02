//! Multi-provider `genai` client construction, endpoint normalization, connection testing,
//! and model discovery.

use std::time::{Duration, Instant};

use anyhow::{Result, anyhow};
use genai::adapter::AdapterKind;
use genai::chat::{ChatOptions, ChatRequest};
use genai::resolver::{AuthData, Endpoint};
use genai::{Client, ModelIden, ServiceTarget, WebConfig};
use navidog_core::{AiProfile, AiProviderKind};
use reqwest::header::{HeaderMap, HeaderValue, USER_AGENT};
use serde_json::Value;

use crate::events::AiTestResult;

/// Identifies Navidog to LLM providers. Without it requests carry no `User-Agent`, and Go-based
/// gateways forward them upstream as `Go-http-client`.
pub const LLM_USER_AGENT: &str = concat!("navidog/", env!("CARGO_PKG_VERSION"));

/// Maps `AiProviderKind` to its native `genai::adapter::AdapterKind`.
pub fn adapter_kind_for(provider: AiProviderKind) -> AdapterKind {
    match provider {
        AiProviderKind::OpenAi | AiProviderKind::OpenAiCompatible => AdapterKind::OpenAI,
        AiProviderKind::Anthropic => AdapterKind::Anthropic,
        AiProviderKind::Gemini => AdapterKind::Gemini,
        AiProviderKind::DeepSeek => AdapterKind::DeepSeek,
        AiProviderKind::OpenRouter => AdapterKind::OpenRouter,
        AiProviderKind::Ollama => AdapterKind::Ollama,
    }
}

/// Ensures custom `base_url` ends with `/` as expected by `genai::resolver::Endpoint`.
pub fn normalize_base_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.ends_with('/') {
        trimmed.to_owned()
    } else {
        format!("{trimmed}/")
    }
}

/// Builds a configured `genai::Client` and `ModelIden` for the given profile and resolved API key.
pub fn build_client(
    profile: &AiProfile,
    api_key: Option<String>,
    model_override: Option<&str>,
) -> Result<(Client, ModelIden)> {
    let model_name = model_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| profile.primary_model().trim());
    if model_name.is_empty() {
        return Err(anyhow!("model name cannot be empty"));
    }

    let adapter_kind = adapter_kind_for(profile.provider);
    let clean_key = api_key.map(|k| k.trim().to_owned()).filter(|k| !k.is_empty());

    if profile.provider.requires_api_key() && clean_key.is_none() {
        return Err(anyhow!(
            "API key is required for {}",
            profile.provider.display_name()
        ));
    }

    let auth = match clean_key {
        Some(key) => AuthData::from_single(key),
        None => AuthData::None,
    };

    let custom_base = profile
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(normalize_base_url);

    let model_iden = ModelIden::new(adapter_kind, model_name);
    let target_model = model_iden.clone();

    let client = Client::builder()
        .with_web_config(WebConfig::default().with_default_headers(HeaderMap::from_iter([(
            USER_AGENT,
            HeaderValue::from_static(LLM_USER_AGENT),
        )])))
        .with_adapter_kind(adapter_kind)
        .with_service_target_resolver_fn(move |mut target: ServiceTarget| {
            target.model = target_model.clone();
            target.auth = auth.clone();
            if let Some(ref url) = custom_base {
                target.endpoint = Endpoint::from_owned(url.clone());
            }
            Ok(target)
        })
        .build()?;

    Ok((client, model_iden))
}

/// Tests an AI profile by sending a tiny completion request and measuring round-trip latency.
pub async fn test_profile(profile: &AiProfile, api_key: Option<String>) -> AiTestResult {
    let started = Instant::now();
    let (client, model_iden) = match build_client(profile, api_key, None) {
        Ok(pair) => pair,
        Err(err) => {
            return AiTestResult {
                ok: false,
                message: err.to_string(),
                latency_ms: started.elapsed().as_millis() as u64,
            };
        }
    };

    let req = ChatRequest::from_user("Reply with exactly: OK");
    let opts = ChatOptions::default().with_max_tokens(16);
    match tokio::time::timeout(
        Duration::from_secs(20),
        client.exec_chat(model_iden, req, Some(&opts)),
    )
    .await
    {
        Ok(Ok(res)) => {
            let reply = res.first_text().unwrap_or("OK").trim();
            AiTestResult {
                ok: true,
                message: format!("Connected ({})", reply.chars().take(48).collect::<String>()),
                latency_ms: started.elapsed().as_millis() as u64,
            }
        }
        Ok(Err(err)) => AiTestResult {
            ok: false,
            message: err.to_string(),
            latency_ms: started.elapsed().as_millis() as u64,
        },
        Err(_) => AiTestResult {
            ok: false,
            message: "Connection test timed out after 20s".to_owned(),
            latency_ms: started.elapsed().as_millis() as u64,
        },
    }
}

/// Curated fallback models when a provider endpoint does not expose a `/models` API.
pub fn curated_models(provider: AiProviderKind) -> Vec<String> {
    match provider {
        AiProviderKind::OpenAi => vec![
            "gpt-4o".into(),
            "gpt-4o-mini".into(),
            "gpt-4.1".into(),
            "gpt-4.1-mini".into(),
            "o3-mini".into(),
        ],
        AiProviderKind::Anthropic => vec![
            "claude-sonnet-4-5".into(),
            "claude-opus-4-1".into(),
            "claude-3-7-sonnet-latest".into(),
            "claude-3-5-haiku-latest".into(),
        ],
        AiProviderKind::Gemini => vec![
            "gemini-2.5-flash".into(),
            "gemini-2.5-pro".into(),
            "gemini-2.0-flash".into(),
        ],
        AiProviderKind::DeepSeek => vec!["deepseek-chat".into(), "deepseek-reasoner".into()],
        AiProviderKind::OpenRouter => vec![
            "anthropic/claude-sonnet-4-5".into(),
            "openai/gpt-4o".into(),
            "google/gemini-2.5-pro".into(),
            "deepseek/deepseek-chat".into(),
        ],
        AiProviderKind::Ollama => vec![
            "qwen2.5-coder:7b".into(),
            "llama3.1:8b".into(),
            "deepseek-r1:8b".into(),
        ],
        AiProviderKind::OpenAiCompatible => vec!["gpt-4o-mini".into()],
    }
}

/// Dynamically fetches available model names from the provider API, falling back to curated presets.
pub async fn fetch_models(profile: &AiProfile, api_key: Option<String>) -> Result<Vec<String>> {
    // Reject cross-origin redirects so provider API keys (including `x-goog-api-key`) stay on the configured origin.
    let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 5 {
            return attempt.error("too many redirects");
        }
        if let Some(prev) = attempt.previous().first() {
            if prev.origin() != attempt.url().origin() {
                return attempt.error("cross-origin redirect rejected");
            }
        }
        attempt.follow()
    });
    let http = reqwest::Client::builder()
        .user_agent(LLM_USER_AGENT)
        .timeout(Duration::from_secs(12))
        .redirect(redirect_policy)
        .build()?;
    let key = api_key.map(|k| k.trim().to_owned()).filter(|k| !k.is_empty());

    let fetched = match profile.provider {
        AiProviderKind::Ollama => {
            let base = profile
                .base_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("http://127.0.0.1:11434")
                .trim_end_matches('/');
            let url = format!("{base}/api/tags");
            let resp = http.get(url).send().await.map_err(|e| e.without_url())?;
            let json: Value = resp
                .error_for_status()
                .map_err(|e| e.without_url())?
                .json()
                .await
                .map_err(|e| e.without_url())?;
            json["models"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| m["name"].as_str().map(str::to_owned))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default()
        }
        AiProviderKind::Anthropic => {
            let base = profile
                .base_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("https://api.anthropic.com/v1")
                .trim_end_matches('/');
            let url = format!("{base}/models");
            let mut req = http.get(url).header("anthropic-version", "2023-06-01");
            if let Some(ref k) = key {
                req = req.header("x-api-key", k);
            }
            let json: Value = req
                .send()
                .await
                .map_err(|e| e.without_url())?
                .error_for_status()
                .map_err(|e| e.without_url())?
                .json()
                .await
                .map_err(|e| e.without_url())?;
            json["data"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| m["id"].as_str().map(str::to_owned))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default()
        }
        AiProviderKind::Gemini => {
            let base = profile
                .base_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("https://generativelanguage.googleapis.com/v1beta")
                .trim_end_matches('/');
            let url = format!("{base}/models");
            let mut req = http.get(url);
            if let Some(ref k) = key {
                req = req.header("x-goog-api-key", k);
            }
            let json: Value = req
                .send()
                .await
                .map_err(|e| e.without_url())?
                .error_for_status()
                .map_err(|e| e.without_url())?
                .json()
                .await
                .map_err(|e| e.without_url())?;
            json["models"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| m["name"].as_str())
                        .map(|n| n.strip_prefix("models/").unwrap_or(n).to_owned())
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default()
        }
        AiProviderKind::OpenAi
        | AiProviderKind::DeepSeek
        | AiProviderKind::OpenRouter
        | AiProviderKind::OpenAiCompatible => {
            let default_base = match profile.provider {
                AiProviderKind::OpenAi => "https://api.openai.com/v1",
                AiProviderKind::DeepSeek => "https://api.deepseek.com/v1",
                AiProviderKind::OpenRouter => "https://openrouter.ai/api/v1",
                _ => "",
            };
            let base = profile
                .base_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(default_base)
                .trim_end_matches('/');
            if base.is_empty() {
                return Ok(curated_models(profile.provider));
            }
            let url = format!("{base}/models");
            let mut req = http.get(url);
            if let Some(ref k) = key {
                req = req.bearer_auth(k);
            }
            let json: Value = req
                .send()
                .await
                .map_err(|e| e.without_url())?
                .error_for_status()
                .map_err(|e| e.without_url())?
                .json()
                .await
                .map_err(|e| e.without_url())?;
            json["data"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| m["id"].as_str().map(str::to_owned))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default()
        }
    };

    if fetched.is_empty() {
        return Ok(curated_models(profile.provider));
    }

    let mut deduped = fetched;
    deduped.sort();
    deduped.dedup();
    Ok(deduped)
}
