//! Вход через QR-код Steam Guard (`IAuthenticationService` на `api.steampowered.com`).
//! Протокол использует минимальный protobuf-энкодер без внешних зависимостей.
//! `request_id` и полученные токены остаются в памяти Rust-ядра и в окно не передаются.

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use qrcode::{Color, QrCode};
use serde::Serialize;
use serde_json::Value;

use crate::steam::SteamError;
use crate::token::TokenInfo;

const DEVICE_NAME: &str = "Rust Skin Stacker";
/// `k_EAuthTokenPlatformType_WebBrowser = 2`: выдаёт `access_token`, подходящий для Web API инвентаря.
const PLATFORM_WEB_BROWSER: u64 = 2;
const WEBSITE_ID: &str = "Community";
const DEFAULT_INTERVAL_MS: u64 = 5_000;
const MIN_INTERVAL_MS: u64 = 2_000;
const MAX_INTERVAL_MS: u64 = 15_000;

/// Матрица QR-кода для отрисовки в окне через `<svg>`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QrMatrix {
    pub size: usize,
    /// Строка длины `size * size` из `'1'` (тёмный модуль) и `'0'` (светлый), построчно.
    pub modules: String,
}

/// Ответ на старт QR-сессии: сама матрица и интервал опроса.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QrChallenge {
    pub qr: QrMatrix,
    pub interval_ms: u64,
}

/// Состояние опроса QR-сессии для окна.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum QrPoll {
    /// Ждём сканирования или подтверждения в телефоне; при ротации Steam приходит новый `qr`.
    Pending {
        scanned: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        qr: Option<QrMatrix>,
    },
    /// Вход подтверждён: токен уже сохранён в ядре.
    SignedIn { token: TokenInfo },
    /// Сессия истекла или отклонена.
    Expired,
}

/// Активная QR-сессия в памяти ядра.
#[derive(Clone)]
pub struct QrSession {
    pub client_id: u64,
    pub request_id: Vec<u8>,
    pub interval_ms: u64,
}

/// Внутренний результат разбора `PollAuthSessionStatus`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PollStep {
    Pending {
        scanned: bool,
        rotated_qr: Option<QrMatrix>,
    },
    AccessToken(String),
}

/// Кодирует `CAuthentication_BeginAuthSessionViaQR_Request` в base64 для `input_protobuf_encoded`.
pub fn encode_begin_request() -> String {
    let mut device = Vec::new();
    field_bytes(&mut device, 1, DEVICE_NAME.as_bytes());
    field_varint(&mut device, 2, PLATFORM_WEB_BROWSER);

    let mut req = Vec::new();
    field_bytes(&mut req, 3, &device);
    field_bytes(&mut req, 4, WEBSITE_ID.as_bytes());
    STANDARD.encode(req)
}

/// Кодирует `CAuthentication_PollAuthSessionStatus_Request` в base64 для `input_protobuf_encoded`.
pub fn encode_poll_request(client_id: u64, request_id: &[u8]) -> String {
    let mut req = Vec::new();
    field_varint(&mut req, 1, client_id);
    field_bytes(&mut req, 2, request_id);
    STANDARD.encode(req)
}

/// Строит матрицу QR-кода из `challenge_url`.
pub fn render_matrix(url: &str) -> Result<QrMatrix, SteamError> {
    let code = QrCode::new(url.as_bytes()).map_err(|_| SteamError::BadResponse)?;
    let size = code.width();
    let mut modules = String::with_capacity(size * size);
    for y in 0..size {
        for x in 0..size {
            modules.push(match code[(x, y)] {
                Color::Dark => '1',
                Color::Light => '0',
            });
        }
    }
    Ok(QrMatrix { size, modules })
}

/// Разбирает `response` от `BeginAuthSessionViaQR`.
pub fn parse_begin_response(response: &Value) -> Result<(QrSession, QrChallenge), SteamError> {
    let client_id = parse_u64_field(response.get("client_id")).ok_or(SteamError::BadResponse)?;
    let challenge_url = response
        .get("challenge_url")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or(SteamError::BadResponse)?;
    let request_id_b64 = response
        .get("request_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or(SteamError::BadResponse)?;
    let request_id = STANDARD
        .decode(request_id_b64)
        .map_err(|_| SteamError::BadResponse)?;
    let interval_secs = response
        .get("interval")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or((DEFAULT_INTERVAL_MS / 1000) as f64);
    let interval_ms =
        ((interval_secs * 1000.0).round() as u64).clamp(MIN_INTERVAL_MS, MAX_INTERVAL_MS);
    let qr = render_matrix(challenge_url)?;
    Ok((
        QrSession {
            client_id,
            request_id,
            interval_ms,
        },
        QrChallenge { qr, interval_ms },
    ))
}

/// Разбирает `response` от `PollAuthSessionStatus` и обновляет `session` при ротации `client_id`.
pub fn parse_poll_response(
    response: &Value,
    session: &mut QrSession,
) -> Result<PollStep, SteamError> {
    if let Some(access_token) = response
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        return Ok(PollStep::AccessToken(access_token.to_string()));
    }
    if let Some(new_id) = parse_u64_field(response.get("new_client_id")) {
        session.client_id = new_id;
    }
    let rotated_qr = match response
        .get("new_challenge_url")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        Some(url) => Some(render_matrix(url)?),
        None => None,
    };
    let scanned = response
        .get("had_remote_interaction")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Ok(PollStep::Pending {
        scanned,
        rotated_qr,
    })
}

fn parse_u64_field(value: Option<&Value>) -> Option<u64> {
    match value? {
        Value::String(s) => s.parse::<u64>().ok(),
        Value::Number(n) => n.as_u64(),
        _ => None,
    }
}

fn encode_varint(buf: &mut Vec<u8>, mut v: u64) {
    loop {
        let byte = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 {
            buf.push(byte);
            break;
        }
        buf.push(byte | 0x80);
    }
}

fn field_varint(buf: &mut Vec<u8>, field: u64, value: u64) {
    encode_varint(buf, field << 3);
    encode_varint(buf, value);
}

fn field_bytes(buf: &mut Vec<u8>, field: u64, data: &[u8]) {
    encode_varint(buf, (field << 3) | 2);
    encode_varint(buf, data.len() as u64);
    buf.extend_from_slice(data);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn encodes_begin_and_poll_requests() {
        let begin = STANDARD.decode(encode_begin_request()).unwrap();
        // Field 3 (device_details) tag 0x1a, contains device name and platform_type = 2.
        assert_eq!(begin[0], 0x1a);
        assert!(
            begin
                .windows(DEVICE_NAME.len())
                .any(|w| w == DEVICE_NAME.as_bytes())
        );
        assert!(
            begin
                .windows(WEBSITE_ID.len())
                .any(|w| w == WEBSITE_ID.as_bytes())
        );

        let poll = STANDARD
            .decode(encode_poll_request(300, b"\x01\x02"))
            .unwrap();
        // field 1 varint 300 -> 0x08 0xac 0x02; field 2 bytes [1, 2] -> 0x12 0x02 0x01 0x02
        assert_eq!(poll, vec![0x08, 0xac, 0x02, 0x12, 0x02, 0x01, 0x02]);
    }

    #[test]
    fn parses_begin_response_and_builds_qr() {
        let resp = json!({
            "client_id": "9098128436646522165",
            "challenge_url": "https://s.team/q/1/9098128436646522165",
            "request_id": STANDARD.encode(b"req-bytes"),
            "interval": 5.0
        });
        let (session, challenge) = parse_begin_response(&resp).unwrap();
        assert_eq!(session.client_id, 9098128436646522165);
        assert_eq!(session.request_id, b"req-bytes");
        assert_eq!(challenge.interval_ms, 5000);
        assert!(challenge.qr.size >= 21);
        assert_eq!(
            challenge.qr.modules.len(),
            challenge.qr.size * challenge.qr.size
        );
        assert!(challenge.qr.modules.bytes().all(|b| b == b'0' || b == b'1'));
    }

    #[test]
    fn clamps_begin_interval() {
        let resp = json!({
            "client_id": "42",
            "challenge_url": "https://s.team/q/1/42",
            "request_id": STANDARD.encode(b"x"),
            "interval": 0.1
        });
        let (_, challenge) = parse_begin_response(&resp).unwrap();
        assert_eq!(challenge.interval_ms, MIN_INTERVAL_MS);
    }

    #[test]
    fn parses_poll_pending_rotation_and_access_token() {
        let mut session = QrSession {
            client_id: 10,
            request_id: vec![1, 2],
            interval_ms: 5000,
        };
        let step = parse_poll_response(
            &json!({
                "had_remote_interaction": true,
                "new_client_id": "20",
                "new_challenge_url": "https://s.team/q/1/20"
            }),
            &mut session,
        )
        .unwrap();
        assert_eq!(session.client_id, 20);
        match step {
            PollStep::Pending {
                scanned,
                rotated_qr,
            } => {
                assert!(scanned);
                assert!(rotated_qr.is_some());
            }
            other => panic!("expected Pending, got {other:?}"),
        }

        let done = parse_poll_response(
            &json!({ "access_token": "ey.tok.sig", "refresh_token": "ey.ref.sig" }),
            &mut session,
        )
        .unwrap();
        assert_eq!(done, PollStep::AccessToken("ey.tok.sig".into()));
    }
}
