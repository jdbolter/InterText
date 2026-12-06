#!/usr/bin/env node
// CLI entry point for the synthetic-reader harness. Wires together argument
// parsing, environment checks, the real text's public section data, an OpenAI
// reader, and the session loop — then writes the transcript. Kept thin
// deliberately: all the actual logic lives in synthetic-reader/lib/ and is
// covered by synthetic-reader/test/ without needing a live server or API key.
'use strict';

const path = require('path');

const { parseArgs, HELP } = require('./lib/args');
const { getText } = require('./lib/textRegistry');
const { getProfile } = require('./lib/profiles');
const { extractPublicSectionData } = require('./lib/publicContent');
const { requireOpenAiApiKey, getReaderModel } = require('./lib/env');
const chatClient = require('./lib/chatClient');
const { createReader } = require('./lib/openaiReader');
const { localModelSetting, localResponsesClient } = require('../api/_lib/local-model');
const { runSession } = require('./lib/session');
const { writeRun } = require('./lib/transcript');
const { loadEditorialSection } = require('../api/_lib/editorial-reading');

const DEFAULT_OUT_DIR = path.join(__dirname, 'output');

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(HELP);
    return;
  }

  const textEntry = getText(opts.text);
  const profile = getProfile(opts.profile, { card: opts.card });
  const { sections } = extractPublicSectionData(textEntry);

  if (opts.section > sections.length) {
    throw new Error(
      `--section ${opts.section} is out of range for "${textEntry.id}" — it has ${sections.length} section(s).`
    );
  }

  if (opts.edition.startsWith('editorial-')) {
    // Fail before either model is called. Reading the generated package index here
    // validates availability only; the simulated reader still sees solely the same
    // public section intro and conversation a human would see.
    loadEditorialSection({ textId: opts.text, sectionIndex: opts.section - 1 });
  }

  // H-040: with INTERTEXT_LOCAL_MODEL set (and INTERTEXT_LOCAL_FOR readers or both), the reader is
  // simulated by the local model, without web search and without an OpenAI key.
  const local = localModelSetting(process.env, 'readers');
  const readerModel = local ? local.model : (opts.readerModel || getReaderModel());

  await chatClient.checkServerReachable(opts.baseUrl);

  let client;
  if (local) {
    client = localResponsesClient(local);
  } else {
    const apiKey = requireOpenAiApiKey();
    const OpenAI = require('openai');
    client = new OpenAI({ apiKey });
  }
  const readerProfile = local && profile.allowWebSearch ? { ...profile, allowWebSearch: false } : profile;
  const reader = createReader({ client, model: readerModel, profile: readerProfile });

  const startedAt = new Date().toISOString();
  process.stdout.write(
    `Starting synthetic reader — text: ${textEntry.id}, section: ${opts.section}, profile: ${profile.id}, ` +
      `edition: ${opts.edition}, model: ${readerModel}${local ? ' (local, no web search)' : ''}, turns: ${opts.turns}\n`
  );

  const result = await runSession({
    textEntry,
    sections,
    startSectionIndex: opts.section - 1,
    edition: opts.edition,
    maxTurns: opts.turns,
    baseUrl: opts.baseUrl,
    reader,
    onTurn: (turn) => {
      const summary =
        turn.action === 'message'
          ? `sent a message`
          : turn.action === 'continue'
          ? `continued reading${turn.advancedSection ? ` (advanced to section ${turn.sectionAfter})` : ''}`
          : turn.action === 'navigate'
          ? turn.navigatedTo
            ? `navigated to section ${turn.navigatedTo}`
            : `tried an invalid navigation`
          : turn.action === 'finish'
          ? `finished: ${turn.stopReason}`
          : `FAILED — ${turn.note}`;
      process.stdout.write(`  turn ${turn.turn} (section ${turn.sectionNumber}): ${summary}\n`);
    },
  });

  const meta = {
    textId: textEntry.id,
    ...(textEntry.voiceLabel ? { voiceLabel: textEntry.voiceLabel } : {}),
    startSectionIndex: opts.section - 1,
    profileId: profile.id,
    profileName: profile.name,
    cardApplied: profile.cardApplied,
    profilePrompt: profile.instructions,
    edition: opts.edition,
    readerModel,
    ...(local ? { readerLocal: true, readerWebSearch: false } : {}),
    baseUrl: opts.baseUrl,
    maxTurns: opts.turns,
    startedAt,
    finishedAt: new Date().toISOString(),
  };

  const outDir = opts.out || DEFAULT_OUT_DIR;
  const { dir } = writeRun(outDir, meta, result);

  if (result.stopReason === 'error') {
    process.stdout.write(
      `\nRun stopped early after a failure: ${result.stopDetail}\n` +
        `${result.turns.length} turn(s) were still recorded before the failure.\n` +
        `Transcript written to: ${dir}\n`
    );
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `\nDone. Stop reason: ${result.stopReason}. ${result.turns.length} turn(s) recorded.\n` +
      `Transcript written to: ${dir}\n`
  );
}

main(process.argv.slice(2)).catch((err) => {
  process.stderr.write(`\nsynthetic-reader failed: ${err.message}\n`);
  process.exitCode = 1;
});
