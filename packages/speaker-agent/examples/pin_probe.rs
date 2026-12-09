//! Dev/test helper: TLS 1.3 connect to HOST:PORT trusting ONLY the given SHA-256 fingerprint.
//! Usage: pin_probe <host:port> <fingerprint-hex>   (exit 0 = handshake OK, 2 = rejected)
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let addr = &args[1];
    let fp_hex = &args[2];
    let mut fp = [0u8; 32];
    for i in 0..32 {
        fp[i] = u8::from_str_radix(&fp_hex[i * 2..i * 2 + 2], 16).unwrap();
    }
    let cfg = xiaoagent_speaker::tls_pin::pinned_client_config(fp).unwrap();
    let connector = tokio_rustls::TlsConnector::from(Arc::clone(&cfg));
    let tcp = tokio::net::TcpStream::connect(addr).await.unwrap();
    let name = rustls::pki_types::ServerName::try_from("ignored.invalid").unwrap().to_owned();
    match connector.connect(name, tcp).await {
        Ok(mut s) => {
            let _ = s.write_all(b"ping").await;
            let mut buf = [0u8; 2];
            let _ = s.read_exact(&mut buf).await;
            println!("PIN_OK {}", String::from_utf8_lossy(&buf));
        }
        Err(e) => {
            println!("PIN_REJECTED {}", e);
            std::process::exit(2);
        }
    }
}
