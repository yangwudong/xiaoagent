pub mod config;
pub mod cpace;
pub mod pair_keys;
pub mod pairing;
pub mod tls_pin;
pub mod dedup;
pub mod executor;
pub mod instruction_watcher;
pub mod log_ring;
pub mod mute_guard;
pub mod protocol_generated;
pub mod ubus_listener;
pub mod ws_client;

#[cfg(test)]
mod tests {
    use crate::config::AgentConfig;
    use crate::dedup::InstructionLogReader;
    use crate::executor::{parse_play_status_value, Executor};
    use crate::protocol_generated::{
        AgentToServerMessage, DeviceStatus, EventMessage, EventPayload, HelloMessage,
        PlayBehavior, PlayMusicParams, RpcCommand, ServerToAgentMessage, TtsParams,
        PROTOCOL_VERSION,
    };
    use crate::ubus_listener::{parse_ubus_play_status_line, StatusCoalescer};
    use crate::ws_client::{next_backoff_ms, parse_ipv4_from_ip_addr};
    use serde_json::json;
    use std::time::{Duration, Instant};

    fn test_config() -> AgentConfig {
        AgentConfig {
            server_url: "ws://192.168.1.100:3000/agent/ws".into(),
            token: "test-device-token".into(),
            public_base_url: "http://192.168.1.100:3000".into(),
            cert_sha256: None,
            device_id: String::new(),
            allow_restart_aivs: false,
            instruction_log_path: "/tmp/mico_aivs_lab/instruction.log".into(),
            log_file: Some("/tmp/xiaoagent.log".into()),
            cmd_timeout_ms: 3000,
            default_mute_guard_ms: 8000,
        }
    }

    #[test]
    fn config_rejects_data_log_path_and_non_ws_url() {
        let mut cfg = test_config();
        assert!(cfg.validate().is_ok());

        cfg.log_file = Some("/data/agent.log".into());
        assert!(cfg.validate().is_err());

        cfg.log_file = Some("/tmp/agent.log".into());
        cfg.server_url = "https://example.com".into();
        assert!(cfg.validate().is_err());
    }

    #[test]
    fn protocol_ignores_unknown_fields_for_forward_compat() {
        let raw = r#"{
            "type": "req",
            "id": "r-1",
            "cmd": "play_music",
            "futureTopField": 123,
            "params": {
                "audioId": "xl-1-1",
                "url": "http://192.168.1.100:3000/s/abc",
                "playBehavior": "REPLACE_ALL",
                "futureParamField": true
            }
        }"#;
        let msg: ServerToAgentMessage = serde_json::from_str(raw).expect("should parse");
        match msg {
            ServerToAgentMessage::Req(r) => {
                assert_eq!(r.id, "r-1");
                match r.command {
                    RpcCommand::PlayMusic(p) => {
                        assert_eq!(p.audio_id, "xl-1-1");
                        assert_eq!(p.play_behavior, Some(PlayBehavior::ReplaceAll));
                    }
                    other => panic!("unexpected cmd {:?}", other),
                }
            }
            other => panic!("unexpected msg {:?}", other),
        }
    }

    #[test]
    fn protocol_serializes_hello_and_events_matching_schema() {
        let hello = AgentToServerMessage::Hello(HelloMessage {
            proto: PROTOCOL_VERSION,
            sn: "12345/DEMO00001".into(),
            model: "LX06".into(),
            rom: "1.94.13".into(),
            agent_version: "0.1.0".into(),
            boot_id: "boot-abc".into(),
            t: 42,
            status: DeviceStatus {
                status: 0,
                volume: Some(18),
                ..Default::default()
            },
            local_ip: Some("10.20.30.208".into()),
        });
        let v: serde_json::Value = serde_json::to_value(&hello).unwrap();
        assert_eq!(v["type"], "hello");
        assert_eq!(v["proto"], 1);
        assert_eq!(v["agentVersion"], "0.1.0");
        assert_eq!(v["bootId"], "boot-abc");
        assert_eq!(v["status"]["status"], 0);
        assert_eq!(v["status"]["volume"], 18);
        assert_eq!(v["localIp"], "10.20.30.208");

        let ev = AgentToServerMessage::Event(EventMessage {
            seq: 5,
            t: 99,
            payload: EventPayload::PlayStatus(DeviceStatus {
                status: 1,
                audio_id: Some("xl-2-1".into()),
                ..Default::default()
            }),
        });
        let ev_v: serde_json::Value = serde_json::to_value(&ev).unwrap();
        assert_eq!(ev_v["type"], "event");
        assert_eq!(ev_v["seq"], 5);
        assert_eq!(ev_v["event"], "play_status");
        assert_eq!(ev_v["data"]["audioId"], "xl-2-1");
    }

    #[test]
    fn executor_validates_url_prefix_and_control_chars() {
        let exec = Executor::from_config(&test_config());

        // Valid
        assert!(exec
            .validate_play_music(&PlayMusicParams {
                audio_id: "xl-1-1".into(),
                url: "http://192.168.1.100:3000/s/tok123".into(),
                play_behavior: Some(PlayBehavior::ReplaceAll),
            })
            .is_ok());

        // Wrong host (SSRF/prefix bypass)
        assert!(exec
            .validate_play_music(&PlayMusicParams {
                audio_id: "xl-1-1".into(),
                url: "http://192.168.1.100:3000.evil.com/s/tok".into(),
                play_behavior: None,
            })
            .is_err());

        // Control char injection
        assert!(exec
            .validate_play_music(&PlayMusicParams {
                audio_id: "xl-1-1".into(),
                url: "http://192.168.1.100:3000/s/tok\nrm -rf /".into(),
                play_behavior: None,
            })
            .is_err());

        // TTS length cap
        let long_tts = "a".repeat(201);
        assert!(exec.validate_tts(&TtsParams { text: long_tts }).is_err());
        assert!(exec.validate_tts(&TtsParams { text: "没找到晴天".into() }).is_ok());
    }

    #[tokio::test]
    async fn restart_aivs_is_blocked_when_disabled_in_local_config() {
        let exec = Executor::from_config(&test_config());
        let err = exec.restart_aivs().await.expect_err("must be disabled");
        assert_eq!(err.code, "E_DISABLED");
    }

    #[test]
    fn instruction_dedup_handles_truncation_nul_bytes_and_lru_window() {
        let mut reader = InstructionLogReader::new(16);

        let batch1 = b"{\"header\":{\"id\":\"id-1\",\"name\":\"RecognizeResult\"},\"payload\":{}}\n\0\0\0{\"header\":{\"id\":\"id-2\",\"name\":\"Speak\"},\"payload\":{}}\nnot-json\n";
        let out1 = reader.process_bytes(batch1);
        assert_eq!(out1.len(), 2);

        // Re-reading exact same content emits nothing
        assert!(reader.process_bytes(batch1).is_empty());

        // File truncated and immediately overwritten with LARGER content (previously missed by size < pos!)
        let batch2 = format!(
            "{{\"header\":{{\"id\":\"id-3\",\"name\":\"RecognizeResult\"}},\"payload\":{{\"pad\":\"{}\"}}}}\n",
            "x".repeat(500)
        );
        let out2 = reader.process_bytes(batch2.as_bytes());
        assert_eq!(out2.len(), 1);
        assert!(out2[0].contains("id-3"));

        // Eviction test past 16 entries
        for i in 10..30 {
            let line = format!("{{\"header\":{{\"id\":\"id-{}\"}},\"payload\":{{}}}}\n", i);
            assert_eq!(reader.process_bytes(line.as_bytes()).len(), 1);
        }
        // id-1 was evicted after >16 newer ids
        let replay_id1 = b"{\"header\":{\"id\":\"id-1\"},\"payload\":{}}\n";
        assert_eq!(reader.process_bytes(replay_id1).len(), 1);
    }

    #[test]
    fn ubus_status_parser_and_coalescer() {
        assert_eq!(
            parse_ubus_play_status_line(r#"{ "play_status_broadcast_event": {"status":1} }"#),
            Some(1)
        );
        assert_eq!(
            parse_ubus_play_status_line(r#"{ "play_status_broadcast_event": {"status":0} }"#),
            Some(0)
        );
        assert_eq!(parse_ubus_play_status_line(r#"{"other": 1}"#), None);

        let raw_status = json!({
            "code": 0,
            "info": "{ \"status\": 2, \"volume\": 35, \"loop_type\": 0, \"play_song_detail\": { \"audio_id\": \"xl-3-1\", \"position\": 45000, \"duration\": 240000 } }"
        });
        let st = parse_play_status_value(&raw_status);
        assert_eq!(st.status, 2);
        assert_eq!(st.volume, Some(35));
        assert_eq!(st.loop_type, Some(0));
        assert_eq!(st.audio_id.as_deref(), Some("xl-3-1"));
        assert_eq!(st.position_ms, Some(45000));
        assert_eq!(st.duration_ms, Some(240000));

        let mut c = StatusCoalescer::new(100);
        let t0 = Instant::now();
        assert!(c.should_emit(1, t0));
        assert!(!c.should_emit(1, t0 + Duration::from_millis(50)));
        assert!(c.should_emit(0, t0 + Duration::from_millis(55)));
        assert!(c.should_emit(0, t0 + Duration::from_millis(200)));
    }

    #[test]
    fn backoff_is_bounded_within_jitter() {
        for attempt in 0..10 {
            let ms = next_backoff_ms(attempt, 12345);
            assert!(ms >= 800 && ms <= 12_000, "attempt={} ms={}", attempt, ms);
        }
    }

    #[test]
    fn parses_wlan0_ipv4_from_ip_addr_output() {
        let out = "3: wlan0    inet 10.20.30.208/24 brd 10.20.30.255 scope global wlan0\\       valid_lft forever preferred_lft forever\n";
        assert_eq!(parse_ipv4_from_ip_addr(out).as_deref(), Some("10.20.30.208"));
        assert_eq!(parse_ipv4_from_ip_addr(""), None);
        assert_eq!(parse_ipv4_from_ip_addr("inet 999.1.1.1/24"), None);
    }

    #[test]
    fn log_event_serializes_matching_schema() {
        use crate::protocol_generated::AgentLogData;
        let ev = AgentToServerMessage::Event(EventMessage {
            seq: 3,
            t: 10,
            payload: EventPayload::Log(AgentLogData {
                level: "warn".into(),
                msg: "pong timeout".into(),
            }),
        });
        let v: serde_json::Value = serde_json::to_value(&ev).unwrap();
        assert_eq!(v["event"], "log");
        assert_eq!(v["data"]["level"], "warn");
        assert_eq!(v["data"]["msg"], "pong timeout");
    }

    #[test]
    fn backoff_grows_then_caps() {
        let seed = 0;
        assert!(next_backoff_ms(0, seed) < next_backoff_ms(3, seed));
        assert_eq!(next_backoff_ms(4, seed), next_backoff_ms(20, seed));
    }
}
