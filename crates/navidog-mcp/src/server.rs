use rmcp::handler::server::ServerHandler;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, ErrorData as McpError,
    Implementation, ListResourceTemplatesResult, ListResourcesResult, ListToolsResult,
    PaginatedRequestParams, ReadResourceRequestParams, ReadResourceResponse, ReadResourceResult,
    ServerCapabilities, ServerConfig, Tool, ToolAnnotations,
};
use rmcp::service::{RequestContext, RoleServer, ServiceExt};
use serde_json::{Value, json};

use crate::policy::{McpToolRisk, builtin_tool_catalog};
use crate::resources;
use crate::tools::{McpRuntime, tool_input_schema};

/// Official `rmcp::ServerHandler` implementation backed by `McpRuntime`.
#[derive(Clone)]
pub struct NavidogMcpServer {
    runtime: McpRuntime,
}

impl NavidogMcpServer {
    pub fn new(runtime: McpRuntime) -> Self {
        Self { runtime }
    }

    pub fn runtime(&self) -> &McpRuntime {
        &self.runtime
    }
}

impl ServerHandler for NavidogMcpServer {
    fn get_info(&self) -> ServerConfig {
        let caps = ServerCapabilities::builder()
            .enable_tools()
            .enable_resources()
            .build();
        ServerConfig::new(caps)
            .with_server_info(Implementation::new("navidog-mcp", env!("CARGO_PKG_VERSION")))
            .with_instructions(
                "Navidog MCP Server provides policy-governed access to saved MySQL, MariaDB, PostgreSQL, SQLite, and Redis connections. \
                 Call navidog_list_connections first to discover visible connections and their effective permissions.",
            )
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        let snap = self
            .runtime
            .load_policy_snapshot()
            .map_err(|e| McpError::internal_error(e.to_string(), None))?;

        let tools: Vec<Tool> = builtin_tool_catalog()
            .into_iter()
            .filter(|desc| snap.is_tool_enabled(&desc.name))
            .map(|desc| {
                let schema = tool_input_schema(&desc.name);
                let annotations = match desc.risk {
                    McpToolRisk::ReadOnly => ToolAnnotations::with_title(desc.title.clone())
                        .read_only(true)
                        .destructive(false)
                        .idempotent(true),
                    McpToolRisk::Write => ToolAnnotations::with_title(desc.title.clone())
                        .read_only(false)
                        .destructive(false),
                    McpToolRisk::Full => ToolAnnotations::with_title(desc.title.clone())
                        .read_only(false)
                        .destructive(true),
                    McpToolRisk::Dynamic => ToolAnnotations::with_title(desc.title.clone())
                        .read_only(false)
                        .destructive(true),
                };
                Tool::new(desc.name, desc.description, schema)
                    .with_title(desc.title)
                    .with_annotations(annotations)
            })
            .collect();

        Ok(ListToolsResult::with_all_items(tools))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let args = request
            .arguments
            .map(Value::Object)
            .unwrap_or_else(|| Value::Object(serde_json::Map::new()));

        match self.runtime.call_tool(request.name.as_ref(), args).await {
            Ok(value) => {
                let text = serde_json::to_string_pretty(&value)
                    .unwrap_or_else(|_| value.to_string());
                Ok(CallToolResult::success(vec![ContentBlock::text(text)]).into())
            }
            Err(err) => {
                let payload = json!({
                    "error": {
                        "code": err.code,
                        "message": err.message,
                    }
                });
                let text = serde_json::to_string_pretty(&payload)
                    .unwrap_or_else(|_| err.to_string());
                Ok(CallToolResult::error(vec![ContentBlock::text(text)]).into())
            }
        }
    }

    async fn list_resources(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListResourcesResult, McpError> {
        let snap = self
            .runtime
            .load_policy_snapshot()
            .map_err(|e| McpError::internal_error(e.to_string(), None))?;
        Ok(ListResourcesResult::with_all_items(
            resources::list_resources(&snap),
        ))
    }

    async fn list_resource_templates(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListResourceTemplatesResult, McpError> {
        let snap = self
            .runtime
            .load_policy_snapshot()
            .map_err(|e| McpError::internal_error(e.to_string(), None))?;
        Ok(ListResourceTemplatesResult::with_all_items(
            resources::list_resource_templates(&snap),
        ))
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResponse, McpError> {
        match resources::read_resource(&self.runtime, &request.uri).await {
            Ok(content) => Ok(ReadResourceResult::new(vec![content]).into()),
            Err(err) => Err(McpError::invalid_params(
                format!("{}: {}", err.code, err.message),
                None,
            )),
        }
    }
}

/// Runs the MCP server over standard input/output (stdio transport) until EOF or shutdown.
pub async fn serve_stdio(runtime: McpRuntime) -> anyhow::Result<()> {
    let sessions = runtime.sessions().clone();
    let server = NavidogMcpServer::new(runtime);
    let running = server.serve(rmcp::transport::stdio()).await?;
    let _ = running.waiting().await?;
    sessions.close_all().await;
    Ok(())
}
