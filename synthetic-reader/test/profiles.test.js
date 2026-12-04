'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { PROFILES, listProfileIds, getProfile, renderCard, CARD_CLOSING } = require('../lib/profiles');

test('includes the three current reader profiles (H-036)', () => {
  assert.deepEqual(
    listProfileIds().sort(),
    ['skeptical-colleague', 'cooperative-colleague', 'undergrad-student'].sort()
  );
});

test('every profile has non-empty name, description, instructions, and a research policy', () => {
  for (const id of listProfileIds()) {
    const p = PROFILES[id];
    assert.equal(p.id, id);
    assert.ok(p.name && p.name.trim().length > 0, `${id} missing name`);
    assert.ok(p.description && p.description.trim().length > 0, `${id} missing description`);
    assert.ok(p.instructions && p.instructions.trim().length > 50, `${id} instructions too short`);
    assert.equal(typeof p.allowWebSearch, 'boolean', `${id} missing allowWebSearch policy`);
  }
});

test('the colleagues can research while the undergraduate reads what is on screen', () => {
  assert.equal(PROFILES['skeptical-colleague'].allowWebSearch, true);
  assert.equal(PROFILES['cooperative-colleague'].allowWebSearch, true);
  assert.equal(PROFILES['undergrad-student'].allowWebSearch, false, 'a student reads what is on screen (H-021)');
});

test('getProfile throws a clear error for an unknown profile', () => {
  assert.throws(() => getProfile('nonexistent'), /Unknown profile/);
  assert.throws(() => getProfile('curious'), /Unknown profile/, 'the old profiles are retired');
});

test('profile instructions never reference InterText\'s own config/prompt files', () => {
  // Regression guard: profiles are the harness's own persona prompt, never a copy
  // of a text's behavioralInstructions/synthesisInstructions.
  for (const id of listProfileIds()) {
    assert.doesNotMatch(PROFILES[id].instructions, /config\.js|behavioralInstructions|synthesisInstructions/i);
  }
});

test('instructions are the manner followed by the rendered card, and every work appears in it', () => {
  for (const id of listProfileIds()) {
    const p = PROFILES[id];
    assert.equal(p.cardApplied, true);
    assert.equal(p.instructions, `${p.manner}\n\n${renderCard(p.card)}`);
    assert.ok(p.card.works.length >= 3, `${id} has a reading list`);
    for (const w of p.card.works) {
      assert.ok(p.instructions.includes(w.title), `${id}: "${w.title}" missing from the prompt`);
      assert.ok(p.instructions.includes(`(${w.year})`), `${id}: ${w.year} missing`);
    }
    assert.ok(p.instructions.includes(CARD_CLOSING), `${id} carries the shared closing rule`);
  }
});

test('{ card: false } gives the manner alone', () => {
  for (const id of listProfileIds()) {
    const bare = getProfile(id, { card: false });
    assert.equal(bare.cardApplied, false);
    assert.equal(bare.instructions, PROFILES[id].manner);
    assert.doesNotMatch(bare.instructions, /one turn in three/);
  }
});

// The cards are independent of the book's references on purpose. Where a work is in the book's
// references the reader can raise something the text may cite; the rest the text has no entry for.
// This pins the overlap so a change to a card or to the references shows up here (H-036).
test('the overlap between the cards and the book\'s references is the deliberate one', () => {
  const refs = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', '..', 'digital-plenitude', 'source_texts', 'references.json'), 'utf8')
  );
  const overlap = [];
  for (const id of listProfileIds()) {
    for (const w of PROFILES[id].card.works) {
      const surname = w.author.replace(/\s*\(ed\.\)\s*$/, '').split(' ').pop().toLowerCase();
      const key = `${surname}-${w.year}`;
      if (refs[key]) overlap.push(key);
    }
  }
  assert.deepEqual(
    overlap.sort(),
    ['benjamin-1936', 'jenkins-2006', 'manovich-2001', 'mcluhan-1964', 'murray-1997']
  );
});
