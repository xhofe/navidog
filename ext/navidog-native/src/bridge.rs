//! Generic `nsh_core::JsValue` bridge wrapper backed by `serde_json` and `ts-rs`.
//!
//! Allows `#[module]` functions in `navidog-native` to accept and return real
//! Rust domain structs and tagged enums directly as JavaScript objects (without
//! manual `JSON.stringify` / `JSON.parse` on the TypeScript side), while
//! automatically emitting their exact `ts-rs` TypeScript declarations—including
//! discriminated unions and transitive dependencies—into `.nsh/types/navidog-native.d.ts`.

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

use nsh_core::element::{JsHost, JsIn, JsOwned, JsValue, PropError, TsTypes};
use serde::Serialize;
use serde::de::DeserializeOwned;
use ts_rs::{Config, TS, TypeVisitor};

/// Bidirectional JS ↔ Rust bridge wrapper for any `Serialize + DeserializeOwned + TS` type.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Bridge<T>(pub T);

impl<T> From<T> for Bridge<T> {
    fn from(value: T) -> Self {
        Self(value)
    }
}

/// Output-only JS bridge wrapper for `Serialize + TS` types that are only returned from Rust.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeOut<T>(pub T);

impl<T> From<T> for BridgeOut<T> {
    fn from(value: T) -> Self {
        Self(value)
    }
}

fn intern_ts_name(name: &str) -> &'static str {
    static INTERNED: OnceLock<Mutex<HashSet<&'static str>>> = OnceLock::new();
    let mut set = INTERNED
        .get_or_init(|| Mutex::new(HashSet::new()))
        .lock()
        .expect("TS type name interner lock poisoned");
    if let Some(&existing) = set.get(name) {
        return existing;
    }
    let leaked: &'static str = Box::leak(name.to_owned().into_boxed_str());
    set.insert(leaked);
    leaked
}

/// Recursively registers `T` and all of its `ts-rs` transitive dependencies into `TsTypes`.
pub(crate) fn declare_ts_type<T: TS + 'static + ?Sized>(types: &mut TsTypes, cfg: &Config) {
    struct Visitor<'a> {
        types: &'a mut TsTypes,
        cfg: &'a Config,
    }

    impl TypeVisitor for Visitor<'_> {
        fn visit<D: TS + 'static + ?Sized>(&mut self) {
            if D::output_path().is_some() {
                declare_ts_type::<D>(self.types, self.cfg);
            } else {
                D::visit_generics(self);
            }
        }
    }

    if T::output_path().is_none() {
        T::visit_generics(&mut Visitor { types, cfg });
        return;
    }

    let name = intern_ts_name(&T::ident(cfg));
    types.declare(name, |types| {
        T::visit_dependencies(&mut Visitor { types, cfg });
        T::visit_generics(&mut Visitor { types, cfg });
        let decl = T::decl(cfg);
        if decl.starts_with("export ") {
            decl
        } else {
            format!("export {decl}")
        }
    });
}

impl<T> JsValue for Bridge<T>
where
    T: Serialize + DeserializeOwned + TS + 'static,
{
    fn ts_type(types: &mut TsTypes) -> String {
        let cfg = Config::default();
        declare_ts_type::<T>(types, &cfg);
        T::name(&cfg)
    }

    fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
        let json = value.to_json()?;
        serde_json::from_value(json)
            .map(Bridge)
            .map_err(|e| PropError(format!("invalid {}: {e}", T::name(&Config::default()))))
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let json = serde_json::to_value(&self.0).map_err(|e| {
            PropError(format!(
                "failed to serialize {}: {e}",
                T::name(&Config::default())
            ))
        })?;
        Ok(JsOwned::new(host, host.json(&json)?))
    }
}

impl<T> JsValue for BridgeOut<T>
where
    T: Serialize + TS + 'static,
{
    fn ts_type(types: &mut TsTypes) -> String {
        let cfg = Config::default();
        declare_ts_type::<T>(types, &cfg);
        T::name(&cfg)
    }

    fn from_js(_value: JsIn<'_>) -> Result<Self, PropError> {
        Err(PropError(format!(
            "{} is an output-only native bridge type",
            T::name(&Config::default())
        )))
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let json = serde_json::to_value(&self.0).map_err(|e| {
            PropError(format!(
                "failed to serialize {}: {e}",
                T::name(&Config::default())
            ))
        })?;
        Ok(JsOwned::new(host, host.json(&json)?))
    }
}
