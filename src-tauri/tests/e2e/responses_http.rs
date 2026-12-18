use super::support::{provider, spawn, spawn_proxy, UPSTREAM_SSE};
use axum::{routing::post, Json, Router};
use loom_router_lib::config::{AppConfig, ProviderProtocol};
use loom_router_lib::proxy;
use std::collections::BTreeMap;

#[tokio::test]
async fn tooling_compat_web_search_reaches_json_validation_instead_of_404() {
    let proxy_url = spawn_proxy(AppConfig::default()).await;
    let response = reqwest::Client::new()
        .post(format!("{proxy_url}/v1/alpha/search"))
        .header("x-loomrouter-token", proxy::local_token())
        .header("content-type", "text/plain")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 415);
}

#[tokio::test]
async fn invalid_json_uses_the_structured_gateway_error_on_both_http_routes() {
    let proxy_url = spawn_proxy(AppConfig::default()).await;

    for path in ["/v1/responses", "/v1/chat/completions"] {
        let response = reqwest::Client::new()
            .post(format!("{proxy_url}{path}"))
            .header("x-loomrouter-token", proxy::local_token())
            .header("content-type", "application/json")
            .body("{")
            .send()
            .await
            .unwrap();

        assert_eq!(response.status().as_u16(), 400, "route: {path}");
        let body: serde_json::Value = response.json().await.unwrap();
        assert_eq!(body["error"]["type"], "gateway_error", "route: {path}");
        assert!(
            body["error"]["message"]
                .as_str()
                .is_some_and(|message| message.contains("invalid JSON body")),
            "route: {path}, body: {body}"
        );
    }
}

#[tokio::test]
async fn responses_stream_end_to_end() {
    // 1. Fake upstream speaking chat.completion.chunk SSE.
    let upstream_app = Router::new().route(
        "/v1/chat/completions",
        post(|| async {
            (
                [("content-type", "text/event-stream")],
                UPSTREAM_SSE.to_string(),
            )
        }),
    );
    let upstream_url = spawn(upstream_app).await;

    // 2. Proxy config pointing at the fake upstream.
    let mut providers = BTreeMap::new();
    providers.insert(
        "test".to_string(),
        provider(
            "test",
            "Test",
            ProviderProtocol::OpenAI,
            format!("{upstream_url}/v1"),
            "sk-test",
            "m",
            None,
        ),
    );
    // Spread the default so adding a config field does not break every
    // test that only cares about the port and the providers.
    let config = AppConfig {
        port: 0,
        providers,
        ..AppConfig::default()
    };
    let proxy_url = spawn_proxy(config).await;

    // 3. Codex-style Responses API streaming request.
    let resp = reqwest::Client::new()
        .post(format!("{proxy_url}/v1/responses"))
        .header("x-loomrouter-token", proxy::local_token())
        .json(&serde_json::json!({
            "model": "test/m",
            "input": "hi",
            "stream": true,
        }))
        .send()
        .await
        .unwrap();
    assert!(resp.status().is_success());
    let body = resp.text().await.unwrap();

    // 4. The downstream stream must be Responses API events.
    assert!(
        body.contains("event: response.created"),
        "missing created:\n{body}"
    );
    assert!(
        body.contains("event: response.output_text.delta"),
        "missing delta:\n{body}"
    );
    assert!(body.contains("\"Hello\""), "missing text:\n{body}");
    assert!(
        body.contains("event: response.completed"),
        "missing completed:\n{body}"
    );
    assert!(
        body.contains("\"input_tokens\":4"),
        "missing usage:\n{body}"
    );
}

/// Stream a Responses request through the proxy against an upstream that
/// answers with `sse`, and return the downstream body.
async fn stream_responses_against(sse: &'static str) -> String {
    stream_responses_via(Router::new().route(
        "/v1/chat/completions",
        post(move || async move { ([("content-type", "text/event-stream")], sse) }),
    ))
    .await
}

/// Same as [`stream_responses_against`], for upstreams that need a custom
/// handler (for example one that never closes its stream).
async fn stream_responses_via(upstream_app: Router) -> String {
    let upstream_url = spawn(upstream_app).await;
    let mut providers = BTreeMap::new();
    providers.insert(
        "test".to_string(),
        provider(
            "test",
            "Test",
            ProviderProtocol::OpenAI,
            format!("{upstream_url}/v1"),
            "sk-test",
            "m",
            None,
        ),
    );
    let config = AppConfig {
        port: 0,
        providers,
        ..AppConfig::default()
    };
    let proxy_url = spawn_proxy(config).await;
    let resp = reqwest::Client::new()
        .post(format!("{proxy_url}/v1/responses"))
        .header("x-loomrouter-token", proxy::local_token())
        .json(&serde_json::json!({"model": "test/m", "input": "hi", "stream": true}))
        .send()
        .await
        .unwrap();
    assert!(resp.status().is_success());
    resp.text().await.unwrap()
}

/// The OpenAI `include_usage` contract (also NotHoly and other OpenAI-shaped
/// gateways) sends usage in a trailing chunk with empty `choices`, after the
/// finish_reason chunk. Completing at finish_reason used to hand Codex
/// `usage: null`, which also blanked the dashboard's token counts.
#[tokio::test]
async fn responses_stream_keeps_usage_sent_after_finish_reason() {
    let body = stream_responses_against(concat!(
        "data: {\"id\":\"c1\",\"choices\":[{\"delta\":{\"role\":\"assistant\"},\"finish_reason\":null}]}\n\n",
        "data: {\"id\":\"c1\",\"choices\":[{\"delta\":{\"content\":\"Hello\"},\"finish_reason\":null}]}\n\n",
        "data: {\"id\":\"c1\",\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
        "data: {\"id\":\"c1\",\"choices\":[],\"usage\":{\"prompt_tokens\":4,\"completion_tokens\":2,\"total_tokens\":6,\"prompt_tokens_details\":{\"cached_tokens\":3}}}\n\n",
        "data: [DONE]\n\n",
    ))
    .await;

    assert_eq!(
        body.matches("event: response.completed").count(),
        1,
        "expected one completion:\n{body}"
    );
    assert!(
        body.contains("\"input_tokens\":4"),
        "missing usage:\n{body}"
    );
    assert!(
        !body.contains("\"usage\":null"),
        "usage was dropped:\n{body}"
    );
}

/// Holding the completion for usage must not hang a stream whose upstream
/// never reports usage: `[DONE]` still closes it, once.
#[tokio::test]
async fn responses_stream_completes_on_done_without_usage() {
    let body = stream_responses_against(concat!(
        "data: {\"id\":\"c1\",\"choices\":[{\"delta\":{\"content\":\"Hello\"},\"finish_reason\":null}]}\n\n",
        "data: {\"id\":\"c1\",\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
        "data: [DONE]\n\n",
    ))
    .await;

    assert_eq!(
        body.matches("event: response.completed").count(),
        1,
        "expected one completion:\n{body}"
    );
    assert!(body.contains("\"Hello\""), "missing text:\n{body}");
}

/// An upstream that finishes the turn and then goes silent with the
/// connection open (no usage, no `[DONE]`, no close) must not leave Codex
/// waiting forever: the held completion is released after the grace period.
#[tokio::test]
async fn responses_stream_completes_when_upstream_stalls_after_finish() {
    let upstream_app = Router::new().route(
        "/v1/chat/completions",
        post(|| async {
            let frames = futures::stream::iter([
                Ok::<_, std::io::Error>(axum::body::Bytes::from_static(
                    b"data: {\"id\":\"c1\",\"choices\":[{\"delta\":{\"content\":\"Hello\"},\"finish_reason\":null}]}\n\n",
                )),
                Ok(axum::body::Bytes::from_static(
                    b"data: {\"id\":\"c1\",\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                )),
            ]);
            let stalled = futures::StreamExt::chain(frames, futures::stream::pending());
            (
                [("content-type", "text/event-stream")],
                axum::body::Body::from_stream(stalled),
            )
        }),
    );

    let body = tokio::time::timeout(
        std::time::Duration::from_secs(20),
        stream_responses_via(upstream_app),
    )
    .await
    .expect("stream never completed after the upstream stalled");

    assert_eq!(
        body.matches("event: response.completed").count(),
        1,
        "expected one completion:\n{body}"
    );
    assert!(body.contains("\"Hello\""), "missing text:\n{body}");
}

#[tokio::test]
async fn responses_non_stream_end_to_end() {
    let upstream_app = Router::new().route(
        "/v1/chat/completions",
        post(|| async {
            axum::Json(serde_json::json!({
                "id": "chatcmpl-x",
                "created": 1,
                "choices": [{"message": {"role": "assistant", "content": "pong"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}
            }))
        }),
    );
    let upstream_url = spawn(upstream_app).await;

    let mut providers = BTreeMap::new();
    providers.insert(
        "test".to_string(),
        provider(
            "test",
            "Test",
            ProviderProtocol::OpenAI,
            format!("{upstream_url}/v1"),
            "sk-test",
            "m",
            None,
        ),
    );
    // Spread the default so adding a config field does not break every
    // test that only cares about the port and the providers.
    let config = AppConfig {
        port: 0,
        providers,
        ..AppConfig::default()
    };
    let proxy_url = spawn_proxy(config).await;

    let resp = reqwest::Client::new()
        .post(format!("{proxy_url}/v1/responses"))
        .header("x-loomrouter-token", proxy::local_token())
        .json(&serde_json::json!({"model": "test/m", "input": "ping"}))
        .send()
        .await
        .unwrap();
    assert!(resp.status().is_success());
    let json: serde_json::Value = resp.json().await.unwrap();
    assert_eq!(json["object"], "response");
    assert_eq!(json["status"], "completed");
    assert_eq!(json["output"][0]["content"][0]["text"], "pong");
}

#[tokio::test]
async fn responses_accepts_compaction_payload_above_default_axum_limit() {
    let upstream_app = Router::new()
        .route(
            "/v1/chat/completions",
            post(|_body: axum::body::Bytes| async {
                axum::Json(serde_json::json!({
                    "id": "chatcmpl-large",
                    "choices": [{"message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}],
                }))
            }),
        )
        .layer(axum::extract::DefaultBodyLimit::max(16 * 1024 * 1024));
    let upstream_url = spawn(upstream_app).await;

    let mut providers = BTreeMap::new();
    providers.insert(
        "test".to_string(),
        provider(
            "test",
            "Test",
            ProviderProtocol::OpenAI,
            format!("{upstream_url}/v1"),
            "sk-test",
            "m",
            None,
        ),
    );
    let proxy_url = spawn_proxy(AppConfig {
        port: 0,
        providers,
        ..AppConfig::default()
    })
    .await;

    let large_input = "x".repeat(3 * 1024 * 1024);
    let resp = reqwest::Client::new()
        .post(format!("{proxy_url}/v1/responses"))
        .header("x-loomrouter-token", proxy::local_token())
        .json(&serde_json::json!({
            "model": "test/m",
            "input": large_input,
            "stream": false,
        }))
        .send()
        .await
        .unwrap();

    let status = resp.status();
    let body = resp.text().await.unwrap();
    assert!(status.is_success(), "unexpected response: {status} {body}");
}

#[tokio::test]
async fn responses_accepts_compaction_payload_above_16_mib() {
    let upstream_app = Router::new()
        .route(
            "/v1/chat/completions",
            post(|_body: axum::body::Bytes| async {
                axum::Json(serde_json::json!({
                    "id": "chatcmpl-large",
                    "choices": [{"message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}],
                }))
            }),
        )
        .layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024));
    let upstream_url = spawn(upstream_app).await;

    let mut providers = BTreeMap::new();
    providers.insert(
        "test".to_string(),
        provider(
            "test",
            "Test",
            ProviderProtocol::OpenAI,
            format!("{upstream_url}/v1"),
            "sk-test",
            "m",
            None,
        ),
    );
    let proxy_url = spawn_proxy(AppConfig {
        port: 0,
        providers,
        ..AppConfig::default()
    })
    .await;

    // 17 MiB is deliberately above the old fixed 16 MiB ceiling, and below
    // the new generous default, so this proves the compaction regression is
    // gone without making the e2e test allocate a full 128 MiB payload.
    let large_input = "x".repeat(17 * 1024 * 1024);
    let resp = reqwest::Client::new()
        .post(format!("{proxy_url}/v1/responses"))
        .header("x-loomrouter-token", proxy::local_token())
        .json(&serde_json::json!({
            "model": "test/m",
            "input": large_input,
            "stream": false,
        }))
        .send()
        .await
        .unwrap();

    let status = resp.status();
    let body = resp.text().await.unwrap();
    assert!(status.is_success(), "unexpected response: {status} {body}");
}

#[tokio::test]
async fn responses_rejects_payload_above_configured_limit() {
    let proxy_url = spawn_proxy(AppConfig {
        port: 0,
        max_request_body_bytes: 1024,
        ..AppConfig::default()
    })
    .await;

    // Keep the body small enough that the proxy can emit its 413 before the
    // client closes the socket mid-write. A large oversized body reliably
    // triggers a connection reset instead of a readable HTTP response.
    let oversized_input = "x".repeat(2 * 1024);
    let resp = reqwest::Client::new()
        .post(format!("{proxy_url}/v1/responses"))
        .header("x-loomrouter-token", proxy::local_token())
        .json(&serde_json::json!({
            "model": "unused/m",
            "input": oversized_input,
            "stream": false,
        }))
        .send()
        .await
        .unwrap();

    let status = resp.status();
    let body = resp.text().await.unwrap();
    assert_eq!(status.as_u16(), 413, "unexpected response: {status} {body}");
}

#[tokio::test]
async fn e2e_005_migrated_single_key_routes_through_principal() {
    let upstream_app = Router::new().route(
        "/v1/responses",
        post(|| async {
            Json(serde_json::json!({
                "id": "resp_1",
                "object": "response",
                "created_at": 1,
                "status": "completed",
                "model": "m",
                "output": [],
                "usage": {
                    "input_tokens": 1,
                    "output_tokens": 1,
                    "input_tokens_details": {"cached_tokens": 0}
                }
            }))
        }),
    );
    let upstream_url = spawn(upstream_app).await;
    let raw = serde_json::json!({
        "port": 0,
        "providers": {
            "test": {
                "id": "test",
                "name": "Test",
                "protocol": "responses",
                "base_url": format!("{upstream_url}/v1"),
                "api_key": "sk-migrated",
                "models": [{"id": "m", "enabled": true}]
            }
        }
    });
    let mut config: AppConfig = serde_json::from_value(raw).unwrap();
    config.migrate_provider_keys();
    assert_eq!(config.providers["test"].keys[0].name, "Principal");
    assert_eq!(
        config.providers["test"].keys[0].api_key.as_deref(),
        Some("sk-migrated")
    );

    let proxy_url = spawn_proxy(config).await;
    let resp = reqwest::Client::new()
        .post(format!("{proxy_url}/v1/responses"))
        .header("x-loomrouter-token", proxy::local_token())
        .json(&serde_json::json!({
            "model": "test/m",
            "input": "hi",
            "stream": false,
        }))
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status().as_u16(), 200);
}
