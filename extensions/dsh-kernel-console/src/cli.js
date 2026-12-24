#!/usr/bin/env node
/**
 * Read-only CLI for @local/dsh-kernel-console.
 *
 * Examples:
 *   node src/cli.js --summary
 *   node src/cli.js --graph --out /tmp/graph.json
 *   node src/cli.js --preview @zaimokuza/dsh-acp-adapter --mode target-slot
 *   node src/cli.js --preview @deepseek-ai/dsh-tools --json
 */

import fs from 'node:fs'
import path from 'node:path'
import {
  DEFAULT_ENGINE_ROOT,
  DEFAULT_PROFILE_PATH,
  DISCOVERY_SCOPES,
  SIMULATION_MODES,
} from './core/constants.js'
import { buildDependencyGraph } from './core/graph-builder.js'
import { previewImpact } from './core/factor-engine.js'

function parseArgs(argv) {
  const args = {
    profile: DEFAULT_PROFILE_PATH,
    engine: DEFAULT_ENGINE_ROOT,
    scope: DISCOVERY_SCOPES.ALL,
    mode: SIMULATION_MODES.CURRENT_CORDIS,
    preview: [],
    summary: false,
    graph: false,
    json: false,
    out: null,
  }

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]
    if (tok === '--profile' && argv[i + 1]) {
      args.profile = argv[++i]
    } else if (tok === '--engine' && argv[i + 1]) {
      args.engine = argv[++i]
    } else if (tok === '--scope' && argv[i + 1]) {
      args.scope = argv[++i]
    } else if (tok === '--mode' && argv[i + 1]) {
      args.mode = argv[++i]
    } else if (tok === '--out' && argv[i + 1]) {
      args.out = argv[++i]
    } else if (tok === '--preview' && argv[i + 1]) {
      const items = argv[++i].split(',').map((s) => s.trim()).filter(Boolean)
      args.preview.push(...items)
    } else if (tok === '--summary') {
      args.summary = true
    } else if (tok === '--graph') {
      args.graph = true
    } else if (tok === '--json') {
      args.json = true
    } else if (tok === '--help' || tok === '-h') {
      console.log(`Usage: node src/cli.js [options]
  --profile <path>     Profile package.json (default: ${DEFAULT_PROFILE_PATH})
  --engine <path>      Engine workspace root (default: ${DEFAULT_ENGINE_ROOT})
  --scope <scope>      host | browser | all (default: all)
  --summary            Print concise dependency web statistics
  --graph              Export full dependency graph JSON
  --preview <pkgs>     Comma-separated package names or scoped IDs to preview
  --mode <mode>        current-cordis | target-slot (default: current-cordis)
  --json               Emit machine-readable JSON
  --out <file>         Write output to file`)
      process.exit(0)
    }
  }
  return args
}

function writeOutput(text, outPath) {
  if (outPath) {
    const abs = path.resolve(outPath)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, text, 'utf8')
    console.error(`Wrote ${abs} (${Buffer.byteLength(text, 'utf8')} bytes)`)
  } else {
    process.stdout.write(text + (text.endsWith('\n') ? '' : '\n'))
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const graph = buildDependencyGraph({
    profilePath: args.profile,
    engineRoot: args.engine,
    scope: args.scope,
  })

  if (args.preview.length > 0) {
    const report = previewImpact(graph, args.preview, {
      simulationMode: args.mode,
      scope: args.scope,
    })
    if (args.json || args.out) {
      writeOutput(JSON.stringify(report, null, 2), args.out)
      return
    }
    const lines = [
      `=== Impact Preview (${report.simulationMode} | scope=${report.scope}) ===`,
      `Targets: ${report.changedIds.join(', ') || '(none)'}`,
      `Execution Mode: ${report.executionMode}`,
      `Reason: ${report.executionReason}`,
      `Counts: changed=${report.counts.changed}, cascadeRestart=${report.counts.cascadeRestart}, clientReload=${report.counts.clientReload}, cutoverProtected=${report.counts.cutoverProtected}, softRebound=${report.counts.softRebound}, advisoryHints=${report.counts.advisoryHints}, foldedStable=${report.counts.foldedStable}`,
      `Comparison: current-cordis restart=${report.comparison.currentCordis.counts.restartClosureTotal} (${report.comparison.currentCordis.executionMode}) vs target-slot restart=${report.comparison.targetSlot.counts.restartClosureTotal} (${report.comparison.targetSlot.executionMode}), reduction=${report.comparison.restartReduction}`,
      `Penetrations in closure: blockers=${report.counts.blockerPenetrationsInClosure}, total=${report.penetrationWarnings.length}; Blocking handles=${report.counts.blockingHandlesInClosure}; Conflicts=${report.counts.conflictCount}`,
    ]
    if (report.cutGates.length > 0) {
      lines.push(`Cut Gates (${report.cutGates.length}):`)
      for (const g of report.cutGates.slice(0, 10)) {
        lines.push(`  - [${g.capability}] ${g.providerId} -> ${g.consumerId}`)
      }
    }
    writeOutput(lines.join('\n'), args.out)
    return
  }

  if (args.summary && !args.graph) {
    const summaryPayload = {
      profile: graph.profile.path,
      scanDurationMs: graph.scanDurationMs,
      stats: graph.stats,
      topFanInHubs: graph.topFanInHubs.slice(0, 10),
      deepCoupledPackages: graph.deepCoupledPackages.slice(0, 15),
    }
    writeOutput(JSON.stringify(summaryPayload, null, 2), args.out)
    return
  }

  writeOutput(JSON.stringify(graph, null, 2), args.out)
}

main()
