#!/usr/bin/env node
/**
 * Deterministic protocol code generator.
 * Reads packages/protocol/schema/protocol.schema.json (single source of truth)
 * and generates:
 *   - packages/protocol/src/generated.ts
 *   - packages/speaker-agent/src/protocol_generated.rs
 *
 * Run with --check in CI to verify generated artifacts match the schema.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(pkgRoot, '../..');
const schemaPath = path.join(pkgRoot, 'schema/protocol.schema.json');
const tsOutPath = path.join(pkgRoot, 'src/generated.ts');
const rsOutPath = path.join(repoRoot, 'packages/speaker-agent/src/protocol_generated.rs');

const checkMode = process.argv.includes('--check');
const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
const defs = schema.$defs;
const protoVersion = schema['x-protocolVersion'];

function refName(ref) {
  return ref.replace('#/$defs/', '');
}

function toSnakeCase(str) {
  return str.replace(/([A-Z])/g, '_$1').toLowerCase().replace(/^_/, '');
}

function toPascalCase(str) {
  return str
    .split(/[_-]/)
    .filter(Boolean)
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase())
    .join('');
}

function schemaTypeToTs(prop) {
  if (!prop || Object.keys(prop).length === 0) return 'unknown';
  if (prop.$ref) return refName(prop.$ref);
  if (prop.const !== undefined) return JSON.stringify(prop.const);
  if (prop.enum) return prop.enum.map((v) => JSON.stringify(v)).join(' | ');
  if (prop.oneOf) return prop.oneOf.map(schemaTypeToTs).join(' | ');
  if (Array.isArray(prop.type)) {
    return prop.type.map((t) => primitiveTs(t)).join(' | ');
  }
  return primitiveTs(prop.type);
}

function primitiveTs(t) {
  switch (t) {
    case 'string':
      return 'string';
    case 'integer':
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'null':
      return 'null';
    case 'object':
      return 'Record<string, unknown>';
    default:
      return 'unknown';
  }
}

function generateTs() {
  const lines = [
    '// AUTO-GENERATED from packages/protocol/schema/protocol.schema.json',
    '// Do NOT edit by hand. Run `pnpm protocol:gen` to regenerate.',
    '',
    `export const PROTOCOL_VERSION = ${protoVersion} as const;`,
    '',
  ];

  for (const [name, def] of Object.entries(defs)) {
    if (def.enum) {
      lines.push(`export type ${name} = ${def.enum.map((v) => JSON.stringify(v)).join(' | ')};`);
      lines.push('');
      continue;
    }
    if (def.oneOf) {
      const variants = def.oneOf.map((branch) => {
        const req = new Set(branch.required ?? []);
        const props = Object.entries(branch.properties ?? {}).map(([k, p]) => {
          const opt = req.has(k) ? '' : '?';
          return `${k}${opt}: ${schemaTypeToTs(p)}`;
        });
        return `{ ${props.join('; ')} }`;
      });
      lines.push(`export type ${name} =`);
      for (const v of variants) {
        lines.push(`  | ${v}`);
      }
      lines.push(';');
      lines.push('');
      continue;
    }
    if (def.type === 'object') {
      const req = new Set(def.required ?? []);
      lines.push(`export interface ${name} {`);
      for (const [k, p] of Object.entries(def.properties ?? {})) {
        const opt = req.has(k) ? '' : '?';
        lines.push(`  ${k}${opt}: ${schemaTypeToTs(p)};`);
      }
      lines.push('}');
      lines.push('');
    }
  }

  lines.push(
    'export type AgentToServerMessage = HelloMessage | EventMessage | ResMessage;',
    'export type ServerToAgentMessage = WelcomeMessage | ErrorMessage | ReqMessage;',
    'export type RpcCommandName = ReqMessage["cmd"];',
    'export type EventName = EventMessage["event"];',
    ''
  );

  return lines.join('\n');
}

function schemaTypeToRust(prop, required) {
  if (!prop || Object.keys(prop).length === 0) return 'Option<serde_json::Value>';
  if (prop.$ref) {
    const inner = refName(prop.$ref);
    const rustInner = inner === 'PlayStatusCode' ? 'u8' : inner;
    return required ? rustInner : `Option<${rustInner}>`;
  }
  if (prop.oneOf) {
    const nonNull = prop.oneOf.filter((p) => p.type !== 'null');
    if (nonNull.length === 1 && prop.oneOf.some((p) => p.type === 'null')) {
      return `Option<${schemaTypeToRust(nonNull[0], true)}>`;
    }
    return 'Option<serde_json::Value>';
  }
  if (Array.isArray(prop.type)) {
    const nonNull = prop.type.filter((t) => t !== 'null');
    const base = primitiveRust(nonNull[0], prop);
    return `Option<${base}>`;
  }
  const base = primitiveRust(prop.type, prop);
  return required ? base : `Option<${base}>`;
}

function primitiveRust(t, prop) {
  switch (t) {
    case 'string':
      return 'String';
    case 'integer': {
      const max = prop?.maximum;
      if (max !== undefined && max <= 255 && (prop?.minimum ?? 0) >= 0) return 'u8';
      return 'u64';
    }
    case 'boolean':
      return 'bool';
    case 'object':
      return 'serde_json::Value';
    default:
      return 'serde_json::Value';
  }
}

function generateRust() {
  const lines = [
    '// AUTO-GENERATED from packages/protocol/schema/protocol.schema.json',
    '// Do NOT edit by hand. Run `pnpm protocol:gen` to regenerate.',
    '// Unknown fields are intentionally ignored (no deny_unknown_fields) for forward compatibility.',
    '',
    '#![allow(dead_code)]',
    '',
    'use serde::{Deserialize, Serialize};',
    '',
    `pub const PROTOCOL_VERSION: u64 = ${protoVersion};`,
    '',
  ];

  // String enums
  for (const [name, def] of Object.entries(defs)) {
    if (def.enum && def.type === 'string') {
      lines.push('#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]');
      lines.push(`pub enum ${name} {`);
      for (const val of def.enum) {
        lines.push(`    #[serde(rename = ${JSON.stringify(val)})]`);
        lines.push(`    ${toPascalCase(val)},`);
      }
      lines.push('}');
      lines.push('');
    }
  }

  // Plain object structs (excluding top-level tagged messages that have explicit enums/structs)
  const plainStructs = [
    'DeviceStatus',
    'ProtocolError',
    'InstructionEventData',
    'MuteGuardExpiredData',
    'AgentLogData',
    'PlayMusicParams',
    'PlayOpParams',
    'SetLoopParams',
    'SeekParams',
    'SetVolumeParams',
    'EmptyParams',
    'TtsParams',
    'MuteGuardParams',
  ];

  const defaultStructs = new Set(['DeviceStatus', 'EmptyParams', 'ProtocolError']);
  for (const name of plainStructs) {
    const def = defs[name];
    const req = new Set(def.required ?? []);
    const derives = defaultStructs.has(name)
      ? 'Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize'
      : 'Debug, Clone, PartialEq, Eq, Serialize, Deserialize';
    lines.push(`#[derive(${derives})]`);
    lines.push(`pub struct ${name} {`);
    for (const [k, p] of Object.entries(def.properties ?? {})) {
      const isReq = req.has(k);
      const rsType = schemaTypeToRust(p, isReq);
      const fieldName = toSnakeCase(k);
      if (fieldName !== k) {
        lines.push(`    #[serde(rename = ${JSON.stringify(k)})]`);
      }
      if (!isReq || rsType.startsWith('Option<')) {
        lines.push('    #[serde(default, skip_serializing_if = "Option::is_none")]');
      }
      lines.push(`    pub ${fieldName}: ${rsType},`);
    }
    lines.push('}');
    lines.push('');
  }

  // HelloMessage, WelcomeMessage, ErrorMessage, ResMessage
  for (const name of ['HelloMessage', 'WelcomeMessage', 'ErrorMessage', 'ResMessage']) {
    const def = defs[name];
    const req = new Set(def.required ?? []);
    lines.push('#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]');
    lines.push(`pub struct ${name} {`);
    for (const [k, p] of Object.entries(def.properties ?? {})) {
      if (k === 'type') continue;
      const isReq = req.has(k);
      const rsType = schemaTypeToRust(p, isReq);
      const fieldName = toSnakeCase(k);
      if (fieldName !== k) {
        lines.push(`    #[serde(rename = ${JSON.stringify(k)})]`);
      }
      if (k === 'data' || k === 'error') {
        lines.push('    #[serde(default)]');
      }
      lines.push(`    pub ${fieldName}: ${rsType},`);
    }
    lines.push('}');
    lines.push('');
  }

  // EventPayload enum (tagged by "event", content "data")
  lines.push('#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]');
  lines.push('#[serde(tag = "event", content = "data")]');
  lines.push('pub enum EventPayload {');
  for (const branch of defs.EventMessage.oneOf) {
    const ev = branch.properties.event.const;
    const dataType = refName(branch.properties.data.$ref);
    lines.push(`    #[serde(rename = ${JSON.stringify(ev)})]`);
    lines.push(`    ${toPascalCase(ev)}(${dataType}),`);
  }
  lines.push('}');
  lines.push('');

  lines.push('#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]');
  lines.push('pub struct EventMessage {');
  lines.push('    pub seq: u64,');
  lines.push('    pub t: u64,');
  lines.push('    #[serde(flatten)]');
  lines.push('    pub payload: EventPayload,');
  lines.push('}');
  lines.push('');

  // RpcCommand enum (tagged by "cmd", content "params")
  lines.push('#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]');
  lines.push('#[serde(tag = "cmd", content = "params")]');
  lines.push('pub enum RpcCommand {');
  for (const branch of defs.ReqMessage.oneOf) {
    const cmd = branch.properties.cmd.const;
    const paramType = refName(branch.properties.params.$ref);
    lines.push(`    #[serde(rename = ${JSON.stringify(cmd)})]`);
    lines.push(`    ${toPascalCase(cmd)}(${paramType}),`);
  }
  lines.push('}');
  lines.push('');

  lines.push('#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]');
  lines.push('pub struct ReqMessage {');
  lines.push('    pub id: String,');
  lines.push('    #[serde(flatten)]');
  lines.push('    pub command: RpcCommand,');
  lines.push('}');
  lines.push('');

  // Envelope enums tagged by "type"
  lines.push('#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]');
  lines.push('#[serde(tag = "type")]');
  lines.push('pub enum AgentToServerMessage {');
  lines.push('    #[serde(rename = "hello")]');
  lines.push('    Hello(HelloMessage),');
  lines.push('    #[serde(rename = "event")]');
  lines.push('    Event(EventMessage),');
  lines.push('    #[serde(rename = "res")]');
  lines.push('    Res(ResMessage),');
  lines.push('}');
  lines.push('');

  lines.push('#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]');
  lines.push('#[serde(tag = "type")]');
  lines.push('pub enum ServerToAgentMessage {');
  lines.push('    #[serde(rename = "welcome")]');
  lines.push('    Welcome(WelcomeMessage),');
  lines.push('    #[serde(rename = "error")]');
  lines.push('    Error(ErrorMessage),');
  lines.push('    #[serde(rename = "req")]');
  lines.push('    Req(ReqMessage),');
  lines.push('}');
  lines.push('');

  return lines.join('\n');
}

const tsCode = generateTs();
const rsCode = generateRust();

if (checkMode) {
  let ok = true;
  for (const [outPath, expected] of [
    [tsOutPath, tsCode],
    [rsOutPath, rsCode],
  ]) {
    if (!fs.existsSync(outPath)) {
      console.error(`MISSING generated file: ${path.relative(repoRoot, outPath)}`);
      ok = false;
      continue;
    }
    const actual = fs.readFileSync(outPath, 'utf8');
    if (actual !== expected) {
      console.error(`DRIFT detected in ${path.relative(repoRoot, outPath)}. Run \`pnpm protocol:gen\`.`);
      ok = false;
    }
  }
  if (!ok) process.exit(1);
  console.log('Protocol generated artifacts match schema.');
} else {
  fs.mkdirSync(path.dirname(tsOutPath), { recursive: true });
  fs.mkdirSync(path.dirname(rsOutPath), { recursive: true });
  fs.writeFileSync(tsOutPath, tsCode, 'utf8');
  fs.writeFileSync(rsOutPath, rsCode, 'utf8');
  console.log('Generated:', path.relative(repoRoot, tsOutPath));
  console.log('Generated:', path.relative(repoRoot, rsOutPath));
}
