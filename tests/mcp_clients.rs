use chronoscope::{engine::Engine, model::Dataset, project::Project};
use serde_json::{json, Value};
fn engine(path: &std::path::Path) -> Engine {
    Engine::new(Project::new(Dataset::default()), path.into()).unwrap()
}
fn connect(e: &Engine, path: &std::path::Path) {
    e.invoke("client_connect",json!({"id":"child","name":"Separate workspace","config":{"transport":"stdio","command":env!("CARGO_BIN_EXE_chronoscope"),"arguments":["--demo-data","--data-dir",path.to_str().unwrap(),"mcp","--root",path.to_str().unwrap()]}})).unwrap();
}
fn tool(e: &Engine, name: &str) -> Value {
    e.invoke("client_tools", json!({"id":"child"})).unwrap()["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["definition"]["name"] == name)
        .unwrap()
        .clone()
}
#[test]
fn actual_stdio_server_discovery_grants_arguments_call_revocation_and_disconnect() {
    let dir = tempfile::tempdir().unwrap();
    let child = tempfile::tempdir().unwrap();
    let e = engine(dir.path());
    connect(&e, child.path());
    assert_eq!(
        e.invoke("client_status", json!({})).unwrap()["connections"][0]["connected"],
        true
    );
    let query = tool(&e, "timescope_query");
    let name = query["definition"]["name"].as_str().unwrap();
    let fingerprint = query["fingerprint"].as_str().unwrap();
    let args = json!({"id":"child","tool":name,"fingerprint":fingerprint,"arguments":{"limit":1,"fields":["id","entity"]}});
    assert!(e
        .invoke("client_call", args.clone())
        .unwrap_err()
        .contains("SCOPE_DENIED"));
    e.invoke(
        "client_grants",
        json!({"id":"child","grants":[{"tool":name,"fingerprint":fingerprint,"access":"read"}]}),
    )
    .unwrap();
    let exposed = e.mcp_client.exposed(false).unwrap();
    assert_eq!(exposed.len(), 1);
    assert!(exposed[0].name.starts_with("external_child_"));
    let result = e.invoke("client_call", args.clone()).unwrap();
    assert_ne!(result["isError"], true);
    assert!(
        result["structuredContent"]["events"]
            .as_array()
            .unwrap()
            .len()
            <= 1
    );
    let mut invalid = args.clone();
    invalid["arguments"]["limit"] = json!(99999);
    assert!(e
        .invoke("client_call", invalid)
        .unwrap_err()
        .contains("INVALID_ARGUMENT"));
    let mut stale = args.clone();
    stale["fingerprint"] = json!("stale");
    assert!(e
        .invoke("client_call", stale)
        .unwrap_err()
        .contains("CONFLICT"));
    let select = tool(&e, "timescope_select");
    e.invoke("client_grants",json!({"id":"child","grants":[{"tool":"timescope_select","fingerprint":select["fingerprint"],"access":"action"}]})).unwrap();
    assert!(e.mcp_client.exposed(false).unwrap().is_empty());
    assert_eq!(e.mcp_client.exposed(true).unwrap().len(), 1);
    let mut action = json!({"id":"child","tool":"timescope_select","fingerprint":select["fingerprint"],"arguments":{"ids":["1"]}});
    assert!(e
        .invoke("client_call", action.clone())
        .unwrap_err()
        .contains("SCOPE_DENIED"));
    action["allow_actions"] = json!(true);
    assert_ne!(e.invoke("client_call", action).unwrap()["isError"], true);
    assert!(e.invoke("client_call", args.clone()).is_err()); // replacing grants revoked query
    e.invoke("client_disconnect", json!({"id":"child"}))
        .unwrap();
    assert!(e.mcp_client.exposed(true).unwrap().is_empty());
    assert!(e
        .invoke("client_call", args)
        .unwrap_err()
        .contains("NOT_FOUND"));
    connect(&e, child.path());
    e.mcp_client.shutdown();
    assert_eq!(
        e.invoke("client_status", json!({})).unwrap()["connections"],
        json!([])
    );
    assert!(e.mcp_client.exposed(true).unwrap().is_empty());
    let restored = engine(dir.path());
    assert_eq!(
        restored.invoke("client_status", json!({})).unwrap()["connections"],
        json!([])
    );
}
#[test]
fn inbound_mcp_and_si_cannot_configure_connections_or_execute_ungranted_programs() {
    let dir = tempfile::tempdir().unwrap();
    let e = engine(dir.path());
    let tools = chronoscope::mcp::tools();
    for name in ["client_connect", "client_grants", "client_disconnect"] {
        assert!(!tools
            .iter()
            .any(|t| t["name"] == format!("timescope_{name}")));
        let reply=chronoscope::mcp::handle(&e,dir.path(),json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":format!("timescope_{name}"),"arguments":{}}})).unwrap();
        assert!(reply.get("error").is_some());
    }
    assert!(e
        .invoke(
            "job_start",
            json!({"command":"client_connect","arguments":{}})
        )
        .is_err());
    assert!(e.invoke("client_connect",json!({"id":"bad","name":"bad","config":{"transport":"stdio","command":"sh","arguments":["-c","true"]}})).is_err());
    for url in [
        "http://example.com/mcp",
        "https://name:secret@example.com/mcp",
        "https://example.com/mcp?key=secret",
    ] {
        assert!(e
            .invoke(
                "client_connect",
                json!({"id":"bad","name":"bad","config":{"transport":"http","url":url}})
            )
            .is_err());
    }
}

#[test]
fn stdio_discovery_and_selected_event_export() {
    let dir = tempfile::tempdir().unwrap();
    let child = tempfile::tempdir().unwrap();
    let e = engine(dir.path());
    connect(&e, child.path());

    let export = tool(&e, "timescope_export_selected");
    let definition = &export["definition"];
    assert_eq!(
        definition["inputSchema"]["required"],
        json!(["kind", "layer"])
    );
    assert_eq!(definition["annotations"]["readOnlyHint"], false);
    assert_eq!(definition["annotations"]["destructiveHint"], false);

    let query = tool(&e, "timescope_query");
    let select = tool(&e, "timescope_select");
    e.invoke(
        "client_grants",
        json!({"id":"child","grants":[
            {"tool":query["definition"]["name"],"fingerprint":query["fingerprint"],"access":"read"},
            {"tool":select["definition"]["name"],"fingerprint":select["fingerprint"],"access":"action"},
            {"tool":definition["name"],"fingerprint":export["fingerprint"],"access":"action"}
        ]}),
    )
    .unwrap();
    let call = |tool: &Value, args: Value| {
        let result = e
            .invoke(
                "client_call",
                json!({"id":"child","tool":tool["definition"]["name"],"fingerprint":tool["fingerprint"],"arguments":args,"allow_actions":true}),
            )
            .unwrap();
        assert_ne!(result["isError"], true, "{result}");
        result["structuredContent"].clone()
    };
    let original = call(&query, json!({"limit":1}))["events"][0].clone();
    call(&select, json!({"ids":[original["id"]]}));
    let exported = call(&export, json!({"kind":"events","layer":original["source"]}));
    assert_eq!(exported["count"], 1);
    let copy = call(&query, json!({"source":exported["name"]}));
    assert_eq!(copy["count"], 1);
    let copy = &copy["events"][0];
    assert_ne!(copy["id"], original["id"]);
    let mut expected = original;
    expected["id"] = copy["id"].clone();
    expected["source"] = exported["name"].clone();
    assert_eq!(*copy, expected);
}

#[test]
fn current_mcp_stdio_discovery_uses_rmcp_and_preserves_workspace_scope() {
    use std::{
        io::{BufRead, BufReader, Write},
        process::{Command, Stdio},
    };
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let fixture = outside.path().join("events.geojson");
    std::fs::write(&fixture, r#"{"type":"FeatureCollection","features":[]}"#).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_timescope"))
        .args(["--demo-data", "--data-dir"])
        .arg(root.path())
        .args(["mcp", "--root"])
        .arg(root.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    let mut id = 0;
    let mut call = |method: &str, mut args: Value| {
        id += 1;
        args["_meta"] = json!({
            "io.modelcontextprotocol/protocolVersion":"2026-07-28",
            "io.modelcontextprotocol/clientInfo":{"name":"TimeScope test","version":"1.0"},
            "io.modelcontextprotocol/clientCapabilities":{},
        });
        writeln!(
            input,
            "{}",
            json!({"jsonrpc":"2.0","method":method,"id":id,"params":args})
        )
        .unwrap();
        let mut line = String::new();
        loop {
            assert!(output.read_line(&mut line).unwrap() > 0);
            let response: Value = serde_json::from_str(&line).unwrap();
            if response["id"] == id {
                break response;
            }
            line.clear();
        }
    };
    let found = call("server/discover", json!({}));
    assert!(
        found["result"]["supportedVersions"]
            .as_array()
            .is_some_and(|versions| versions.contains(&json!("2026-07-28"))),
        "{found}"
    );
    let tools = call("tools/list", json!({}));
    assert!(tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .any(|tool| tool["name"] == "timescope_export_selected"));
    let result = call(
        "tools/call",
        json!({"name":"timescope_query","arguments":{"limit":1,"fields":["id"]}}),
    );
    assert_eq!(
        result["result"]["structuredContent"]["events"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let denied = call(
        "tools/call",
        json!({"name":"timescope_gis_load","arguments":{"path":fixture}}),
    );
    assert_eq!(
        denied["result"]["structuredContent"]["error"]["code"],
        "SCOPE_DENIED"
    );
    let resources = call("resources/list", json!({}));
    assert!(resources["result"]["resources"]
        .as_array()
        .unwrap()
        .iter()
        .any(|resource| resource["uri"] == "chronoscope://workspace"));
    drop(input);
    assert!(child.wait().unwrap().success());
}
