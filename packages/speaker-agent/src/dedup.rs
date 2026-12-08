use std::collections::{HashSet, VecDeque};
use std::path::Path;

const DEFAULT_MAX_SEEN: usize = 256;

/// Whole-file reader + header.id LRU deduplicator for `/tmp/mico_aivs_lab/instruction.log`.
/// Per ADR-002 §1.3:
/// - Always re-reads the entire file (small, truncated on every dialog).
/// - Deduplicates by `header.id` with a 256-entry LRU/FIFO window.
/// - Does NO semantic filtering: validates JSON and forwards raw lines untouched.
pub struct InstructionLogReader {
    max_seen: usize,
    order: VecDeque<String>,
    seen: HashSet<String>,
}

impl Default for InstructionLogReader {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_SEEN)
    }
}

impl InstructionLogReader {
    pub fn new(max_seen: usize) -> Self {
        Self {
            max_seen: max_seen.max(16),
            order: VecDeque::with_capacity(max_seen),
            seen: HashSet::with_capacity(max_seen),
        }
    }

    /// Seed existing lines on startup without emitting historical events.
    pub fn seed_from_path(&mut self, path: &Path) {
        if let Ok(bytes) = std::fs::read(path) {
            let _ = self.process_bytes(&bytes);
        }
    }

    pub fn read_new_lines_from_path(&mut self, path: &Path) -> Vec<String> {
        match std::fs::read(path) {
            Ok(bytes) => self.process_bytes(&bytes),
            Err(_) => Vec::new(),
        }
    }

    pub fn process_bytes(&mut self, bytes: &[u8]) -> Vec<String> {
        // Strip NUL bytes that appear during firmware truncation/rewrite.
        let cleaned: Vec<u8> = bytes.iter().copied().filter(|&b| b != 0).collect();
        let text = String::from_utf8_lossy(&cleaned);
        let mut fresh = Vec::new();

        for line in text.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let parsed: serde_json::Value = match serde_json::from_str::<serde_json::Value>(trimmed) {
                Ok(v) if v.is_object() => v,
                _ => continue,
            };
            let dedup_key = extract_dedup_key(&parsed, trimmed);
            if self.seen.contains(&dedup_key) {
                continue;
            }
            self.record_seen(dedup_key);
            fresh.push(trimmed.to_string());
        }

        fresh
    }

    fn record_seen(&mut self, key: String) {
        if self.seen.insert(key.clone()) {
            self.order.push_back(key);
            while self.order.len() > self.max_seen {
                if let Some(oldest) = self.order.pop_front() {
                    self.seen.remove(&oldest);
                }
            }
        }
    }
}

fn extract_dedup_key(v: &serde_json::Value, raw: &str) -> String {
    if let Some(id) = v
        .get("header")
        .and_then(|h| h.get("id"))
        .and_then(|id| id.as_str())
    {
        if !id.is_empty() {
            return format!("id:{}", id);
        }
    }
    // Fallback deterministic FNV-1a 64-bit hash when a line lacks header.id
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in raw.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("h:{:016x}", hash)
}
