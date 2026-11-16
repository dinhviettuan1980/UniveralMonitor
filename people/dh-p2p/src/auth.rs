//! Device authentication for P2P channel setup, ported from helpers.py.
use aes::cipher::{KeyIvInit, StreamCipher};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use hmac::{Hmac, Mac};
use md5::{Digest, Md5};
use sha2::Sha256;

type AesOfb = ofb::Ofb<aes::Aes256>;

const IV: &[u8; 16] = b"2z52*lk9o6HRyJrf";
const INFO_KEY: &[u8; 32] = b"kRjmsUB&ezmdGLL67H#$ojw@XflcaIaf";
const INFO_IV: &[u8; 16] = b"MydvJw*Iw1w&i^kk";

pub struct Credentials {
    pub username: String,
    pub password: String,
}

/// Decrypt the <Info> payload of /info/device/{serial} and return its salt.
pub fn device_salt(info: &str) -> String {
    let Ok(mut data) = B64.decode(info) else { return String::new() };
    AesOfb::new(INFO_KEY.into(), INFO_IV.into()).apply_keystream(&mut data);
    serde_json::from_slice::<serde_json::Value>(&data)
        .ok()
        .and_then(|v| v["randsalt"].as_str().map(str::to_owned))
        .unwrap_or_default()
}

pub fn key(creds: &Credentials, salt: &str) -> Vec<u8> {
    let digest = Md5::digest(format!("{}:Login to {}:{}", creds.username, salt, creds.password));
    digest.iter().map(|b| format!("{:02X}", b)).collect::<String>().into_bytes()
}

pub fn nonce() -> u32 {
    rand::random::<u32>() & 0x7fff_ffff
}

pub fn encrypt(key: &[u8], nonce: u32, data: &str) -> String {
    let mut dk = [0u8; 32];
    pbkdf2::pbkdf2_hmac::<Sha256>(key, nonce.to_string().as_bytes(), 20000, &mut dk);
    let mut buf = data.as_bytes().to_vec();
    AesOfb::new((&dk).into(), IV.into()).apply_keystream(&mut buf);
    B64.encode(buf)
}

pub fn auth(creds: &Credentials, key: &[u8], nonce: &str, salt: &str, payload: &str) -> String {
    let now = chrono::Utc::now().timestamp();
    let mut mac = Hmac::<Sha256>::new_from_slice(key).unwrap();
    mac.update(format!("{}{}{}", nonce, now, payload).as_bytes());
    let sig = B64.encode(mac.finalize().into_bytes());
    let salt = if salt.is_empty() { String::new() } else { format!("<RandSalt>{}</RandSalt>", salt) };
    format!(
        "<CreateDate>{}</CreateDate><DevAuth>{}</DevAuth><Nonce>{}</Nonce>{}<UserName>{}</UserName>",
        now, sig, nonce, salt, creds.username
    )
}
