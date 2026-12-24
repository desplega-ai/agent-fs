#!/usr/bin/env bun
/**
 * Generate docs/openapi.json and the CLI's help texts
 * (packages/cli/src/op-descriptions.json) from the live op registry.
 * Usage: bun run scripts/sync-openapi.ts
 */
import { generateOpenAPISpec } from "../packages/core/src/openapi.js";
import { getOpDefinition, getRegisteredOps } from "../packages/core/src/ops/index.js";
import { writeFileSync } from "fs";
import { resolve } from "path";

const spec = generateOpenAPISpec();
const json = JSON.stringify(spec, null, 2);
const outPath = resolve(import.meta.dirname!, "../docs/openapi.json");
writeFileSync(outPath, json + "\n");
console.log(`Wrote ${outPath}`);

const descriptions = Object.fromEntries(getRegisteredOps().map((op) => [op, getOpDefinition(op)!.description]));
const descriptionsPath = resolve(import.meta.dirname!, "../packages/cli/src/op-descriptions.json");
writeFileSync(descriptionsPath, JSON.stringify(descriptions, null, 2) + "\n");
console.log(`Wrote ${descriptionsPath}`);
