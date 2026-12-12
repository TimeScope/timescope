//! HTTP clients share a single TLS provider, including the MCP transport.
//! Keep the platform certificate verifier and per-client redirect policies.
fn ensure_provider() {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        // Another client or the embedding application may have installed one first.
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
}

pub fn async_client() -> reqwest::ClientBuilder {
    ensure_provider();
    reqwest::Client::builder()
}

pub fn blocking_client() -> reqwest::blocking::ClientBuilder {
    ensure_provider();
    reqwest::blocking::Client::builder()
}

#[cfg(test)]
mod tests {
    #[test]
    fn both_clients_initialize_without_an_external_tls_bootstrap() {
        let worker = std::thread::spawn(|| super::async_client().build().unwrap());
        super::blocking_client().build().unwrap();
        worker.join().unwrap();
        assert!(rustls::crypto::CryptoProvider::get_default().is_some());
    }
}
