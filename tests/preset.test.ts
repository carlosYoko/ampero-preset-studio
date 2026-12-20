import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  buildPreset, defaultRecipe, generatedPresetSchema, parseGeneratedPreset, parseRecipe, presetFilename, recipeSchema, validateTemplate,
} from '../src/preset.ts';

// Deliberately nonzero unknown bytes, including 507, to detect unintended changes.
function template(): Buffer {
  const bytes = Buffer.alloc(510, 0x7f);
  bytes.write('TSRP', 0);
  bytes.writeUInt32LE(499, 4);
  bytes.writeUInt32LE(40, 32);
  bytes.writeUInt32LE(467, 36);
  bytes.write('MRAP', 40);
  bytes.writeUInt32LE(459, 44);
  bytes[49] = 12;
  bytes.write('Guns Roses', 52);
  const flags = [[143, 0], [176, 1], [209, 1], [242, 0], [275, 1], [308, 0], [341, 0], [374, 0], [407, 1]];
  for (const [offset, flag] of flags) bytes[offset] = flag;
  const words = [
    [210, 63], [212, 77], [214, 50], [216, 50], [218, 50], [220, 50], [222, 50],
    [276, 13], [278, 6], [280, 53], [282, 10], [284, 15], [286, 60], [288, 0], [290, 1801],
    [375, 4], [377, 30], [379, 40], [381, 430], [383, 0], [408, 5], [410, 14],
  ];
  for (const [offset, word] of words) bytes.writeUInt16LE(word, offset);
  for (let i = 0; i < 9; i++) bytes.writeUInt16LE(i, 458 + i * 2);
  writeExpectedChecksum(bytes);
  return bytes;
}

function writeExpectedChecksum(bytes: Buffer): void {
  const sum = bytes.subarray(0, -2).reduce((total, byte) => total + byte, 0) % 256;
  const digits = sum.toString(16).padStart(2, '0');
  bytes[508] = Number.parseInt(digits[0], 16);
  bytes[509] = Number.parseInt(digits[1], 16);
}

const base = template();
const recipe = () => structuredClone(defaultRecipe);

function recipeWithSection<K extends 'fx2' | 'amp' | 'cab' | 'fx3' | 'delay'>(section: K, patch: Record<string, unknown>) {
  return { ...recipe(), [section]: { ...recipe()[section], ...patch } };
}

test('schema and parser require exactly the recipe keys at each level', () => {
  // Match the request schema consumed by Codex (as serialized JSON).
  const schema = JSON.parse(JSON.stringify(recipeSchema));
  for (const [node, keys] of [
    [schema, ['name', 'fx2', 'amp', 'cab', 'fx3', 'delay', 'reverb', 'reverbMix']],
    [schema.properties.fx2, ['model', 'drive', 'tone', 'level']],
    [schema.properties.amp, ['gain', 'presence', 'master', 'bass', 'middle', 'treble']],
    [schema.properties.cab, ['model', 'mic', 'lowCutHz', 'highCutHz']],
    [schema.properties.fx3, ['model', 'depth', 'rate', 'tone']],
    [schema.properties.delay, ['enabled', 'mix', 'feedback', 'timeMs']],
  ]) {
    assert.equal(node.type, 'object');
    assert.equal(node.additionalProperties, false);
    assert.deepEqual(node.required, keys);
    assert.deepEqual(Object.keys(node.properties), keys);
  }
  const input = recipe();
  const parsed = parseRecipe(input);
  assert.deepEqual(parsed, input);
  assert.notStrictEqual(parsed, input);
  assert.notStrictEqual(parsed.cab, input.cab);

  for (const key of ['fx2', 'fx3', 'reverb', 'reverbMix'] as const) {
    const missing: Partial<typeof input> = { ...input };
    delete missing[key];
    assert.throws(() => parseRecipe(missing), new RegExp(`recipe\\.${key} es obligatorio`));
  }
  const { drive: _drive, ...missingDrive } = input.fx2;
  const { gain: _gain, ...missingGain } = input.amp;
  const { rate: _rate, ...missingRate } = input.fx3;
  for (const [invalid, error] of [
    [null, /debe ser un objeto/],
    [[], /debe ser un objeto/],
    [{ ...input, fx2: missingDrive }, /fx2.drive.*obligatorio/],
    [{ ...input, amp: missingGain }, /amp.gain.*obligatorio/],
    [{ ...input, fx3: missingRate }, /fx3.rate.*obligatorio/],
    [{ ...input, amp: [] }, /amp.*debe ser un objeto/],
    [{ ...input, extra: true }, /extra.*no está permitido/],
    [recipeWithSection('cab', { volume: 70 }), /cab.volume.*no está permitido/],
    [recipeWithSection('fx3', { sync: 1 }), /fx3.sync.*no está permitido/],
    [{ ...input, reverb: 'false' }, /reverb/],
    [recipeWithSection('delay', { enabled: 0 }), /delay.enabled/],
  ] as const) assert.throws(() => parseRecipe(invalid), error);
});

test('generated preset schema requires bounded target and guitar memory, separate from the recipe', () => {
  const { properties, required, additionalProperties } = generatedPresetSchema;
  assert.equal(additionalProperties, false);
  assert.deepEqual(required, ['recipe', 'memory']);
  assert.equal(properties.recipe, recipeSchema);
  assert.equal(properties.memory.additionalProperties, false);
  assert.deepEqual(properties.memory.required, ['target', 'guitar']);
  assert.equal(properties.memory.properties.target.maxLength, 480);
  assert.equal(properties.memory.properties.guitar.maxLength, 240);

  const memory = { target: 'x'.repeat(480), guitar: 'x'.repeat(240) };
  assert.deepEqual(parseGeneratedPreset({ recipe: recipe(), memory }), { recipe: recipe(), memory });
  assert.deepEqual(parseGeneratedPreset({ recipe: recipe(), memory: { target: '', guitar: '' } }).memory, { target: '', guitar: '' });
  assert.throws(() => parseGeneratedPreset({ recipe: recipe() }), /output\.memory/);
  for (const bad of [null, {}, { guitar: '' }, { ...memory, extra: true }, { ...memory, target: 'x'.repeat(481) }, { ...memory, guitar: '🎸'.repeat(121) }]) {
    assert.throws(() => parseGeneratedPreset({ recipe: recipe(), memory: bad }), /output\.memory/);
  }
  assert.throws(() => parseRecipe({ ...recipe(), memory }), /memory/);
});

test('schema and parser agree on the ASCII name rule', () => {
  const { pattern, minLength, maxLength } = recipeSchema.properties.name;
  const regex = new RegExp(pattern);
  const valid = (name: string) => name.length >= minLength && name.length <= maxLength && regex.test(name);
  for (const name of ['X', ' Lead-2_A ', '  _ ', '0123456789']) {
    assert.equal(valid(name), true, JSON.stringify(name));
    assert.equal(parseRecipe({ ...recipe(), name }).name, name);
  }
  for (const name of ['', ' ', ' '.repeat(10), '\t ', 'Eleven Byte', 'a/b', 'a\\b', 'Café', 'Sweet\n', 'A\0B', '..', 'a"b']) {
    assert.equal(valid(name), false, JSON.stringify(name));
    assert.throws(() => parseRecipe({ ...recipe(), name }), /name/);
  }
});

test('requires supported effect model literals and 0–100 integer controls', () => {
  const { fx2, fx3, reverbMix } = recipeSchema.properties;
  assert.deepEqual(fx2.properties.model.enum, ['Off', 'Green Drive', 'Big Pie', 'Face Fuzz', 'Comprosso']);
  assert.deepEqual(fx3.properties.model.enum, ['Off', 'Aozora Chorus', 'Pulser']);
  for (const control of [fx2.properties.drive, fx2.properties.tone, fx2.properties.level,
    fx3.properties.depth, fx3.properties.rate, fx3.properties.tone, reverbMix]) {
    assert.equal(control.type, 'integer');
    assert.equal(control.minimum, 0);
    assert.equal(control.maximum, 100);
  }
  for (const value of [0, 100]) {
    const input = recipe();
    input.fx2 = { model: 'Big Pie', drive: value, tone: value, level: value };
    input.fx3 = { model: 'Aozora Chorus', depth: value, rate: value, tone: value };
    input.reverbMix = value;
    assert.deepEqual(parseRecipe(input), input);
  }
  for (const value of [-1, 101, 0.5, '14']) {
    assert.throws(() => parseRecipe({ ...recipe(), reverbMix: value }), /reverbMix/);
  }
});

test('rejects unknown models and non-representable parameters', () => {
  for (const [section, key, values] of [
    ['fx2', 'model', ['off', 'Aozora Chorus', 'constructor', 0]],
    ['fx2', 'drive', [-1, 101, 0.5, '50']],
    ['fx2', 'tone', [-1, 101, 0.5]],
    ['fx2', 'level', [-1, 101, 0.5]],
    ['amp', 'gain', [-1, 101, 2.5, '50', Number.NaN]],
    ['cab', 'model', ['Unknown', 'constructor']],
    ['cab', 'mic', ['Dyn58', 1]],
    ['cab', 'lowCutHz', [-1, 19, 2001, 20.5]],
    ['cab', 'highCutHz', [-1, 1990, 6701, 20010]],
    ['fx3', 'model', ['pulser', 'Face Fuzz', 'constructor', 0]],
    ['fx3', 'depth', [-1, 101, 0.5]],
    ['fx3', 'rate', [-1, 101, 0.5, '20']],
    ['fx3', 'tone', [-1, 101, 0.5]],
    ['delay', 'mix', [-1, 101]],
    ['delay', 'feedback', [101, 5.5]],
    ['delay', 'timeMs', [19, 4001, 320.1, Infinity]],
  ] as const) {
    for (const value of values) {
      assert.throws(() => parseRecipe(recipeWithSection(section, { [key]: value })), new RegExp(`${section}\\.${key}`));
    }
  }
});

test('validates the captured structure, including the checksum contribution of byte 507', () => {
  validateTemplate(base);
  assert.throws(() => validateTemplate(base.subarray(1)), /510 bytes/);
  for (const offset of [0, 40]) {
    const bad = Buffer.from(base);
    bad[offset] = 0;
    writeExpectedChecksum(bad);
    assert.throws(() => validateTemplate(bad), /marcas TSRP y MRAP/);
  }
  for (const offset of [4, 32, 36, 44]) {
    const bad = Buffer.from(base);
    bad[offset] ^= 1;
    writeExpectedChecksum(bad);
    assert.throws(() => validateTemplate(bad), /campos de longitud/);
  }
  for (const offset of [100, 507, 508, 509]) {
    const bad = Buffer.from(base);
    bad[offset] ^= 1;
    assert.throws(() => validateTemplate(bad), /suma de comprobación/);
    assert.throws(() => buildPreset(bad, recipe()), /suma de comprobación/);
  }
  for (const offset of [210, 276, 375, 408]) {
    const bad = Buffer.from(base);
    bad.writeUInt16LE(194, offset);
    writeExpectedChecksum(bad);
    assert.throws(() => validateTemplate(bad), /Marshell 800/);
  }
  for (const offset of [176, 341]) {
    const badFlag = Buffer.from(base);
    badFlag[offset] = 2;
    writeExpectedChecksum(badFlag);
    assert.throws(() => validateTemplate(badFlag), /indicadores de activación/);
  }
});

test('rejects enabled unmanaged blocks and noncanonical 16-bit signal order', () => {
  for (const offset of [143, 242, 308]) {
    const bad = Buffer.from(base);
    bad[offset] = 1;
    writeExpectedChecksum(bad);
    assert.throws(() => validateTemplate(bad), /FX1, NR y EQ/);
    assert.throws(() => buildPreset(bad, recipe()), /FX1, NR y EQ/);
  }

  const swapped = Buffer.from(base);
  swapped.writeUInt16LE(6, 460);
  swapped.writeUInt16LE(1, 470);
  writeExpectedChecksum(swapped);
  assert.throws(() => validateTemplate(swapped), /orden original/);
  assert.throws(() => buildPreset(swapped, recipe()), /orden original/);

  const wide = Buffer.from(base);
  wide.writeUInt16LE(0x108, 474);
  writeExpectedChecksum(wide);
  assert.throws(() => validateTemplate(wide), /orden original/);
});

test('builds the exact Sweet Lead patch deterministically without mutating the inputs', () => {
  const before = Buffer.from(base);
  const input = recipe();
  assert.equal(input.fx2.model, 'Off');
  assert.equal(input.fx3.model, 'Off');
  assert.equal(input.reverbMix, 14);
  const expected = Buffer.from(base);
  expected.write('Sweet Lead', 52);
  expected[176] = 0;
  expected.writeUInt16LE(60, 212);
  expected.writeUInt16LE(44, 214);
  expected.writeUInt16LE(42, 218);
  expected.writeUInt16LE(66, 220);
  expected.writeUInt16LE(23, 276);
  expected.writeUInt16LE(3, 278);
  expected.writeUInt16LE(35, 284);
  expected.writeUInt16LE(61, 288);
  expected.writeUInt16LE(470, 290);
  expected[374] = 1;
  expected.writeUInt16LE(16, 377);
  expected.writeUInt16LE(24, 379);
  expected.writeUInt16LE(300, 381);
  writeExpectedChecksum(expected);

  const actual = buildPreset(base, input);
  assert.deepEqual(actual, expected);
  assert.deepEqual(buildPreset(base, input), actual);
  assert.deepEqual(base, before);
  assert.deepEqual(input, recipe());
  validateTemplate(actual);
});

function expectedEffectBlock(id: number, parameters: readonly number[]): Buffer {
  return Buffer.concat([
    Buffer.from([1, id, 0]),
    Buffer.from(parameters.flatMap((value) => [value, 0])),
    Buffer.from('0008'.repeat(15 - parameters.length), 'hex'),
  ]);
}

test('FX2 encodes each model in firmware parameter order, clearing all unused slots', () => {
  const baseline = buildPreset(base, recipe());
  for (const [model, id, parameters] of [
    ['Green Drive', 0, [73, 42, 0]],
    ['Big Pie', 4, [73, 42, 0]],
    ['Face Fuzz', 5, [73, 0]],
    ['Comprosso', 48, [73, 0]],
  ] as const) {
    const input = recipe();
    input.fx2 = { model, drive: 73, tone: 42, level: 0 };
    const expected = Buffer.from(baseline);
    expectedEffectBlock(id, parameters).copy(expected, 176);
    writeExpectedChecksum(expected);
    const actual = buildPreset(base, input);
    assert.deepEqual(actual, expected, model);
    validateTemplate(actual);
  }
});

test('FX3 writes free-running rate and model-specific sync slots without changing neighboring blocks', () => {
  const baseline = buildPreset(base, recipe());
  for (const [model, id, parameters] of [
    ['Aozora Chorus', 0, [21, 100, 64, 0]],
    ['Pulser', 9, [21, 100, 0]],
  ] as const) {
    const input = recipe();
    input.fx3 = { model, depth: 21, rate: 100, tone: 64 };
    const expected = Buffer.from(baseline);
    expectedEffectBlock(id, parameters).copy(expected, 341);
    writeExpectedChecksum(expected);
    const actual = buildPreset(base, input);
    assert.deepEqual(actual, expected, model);
    validateTemplate(actual);
  }
});

test('turning FX2 and FX3 Off changes only their flags and checksum, even for other valid template models', () => {
  const sample = buildPreset(base, recipe());
  expectedEffectBlock(1, [12, 34, 56]).copy(sample, 176); // Super Drive
  expectedEffectBlock(1, [65, 43, 21, 0]).copy(sample, 341); // Grand Choruium
  writeExpectedChecksum(sample);
  const input = recipe();
  input.fx2 = { model: 'Off', drive: 9, tone: 8, level: 7 };
  input.fx3 = { model: 'Off', depth: 6, rate: 5, tone: 4 };
  const expected = Buffer.from(sample);
  expected[176] = 0;
  expected[341] = 0;
  writeExpectedChecksum(expected);
  const actual = buildPreset(sample, input);
  assert.deepEqual(actual, expected);
  validateTemplate(actual);
});

test('Izumi mix and bypass are independent and preserve the model, decay and trail', () => {
  const baseline = buildPreset(base, recipe());
  for (const [reverb, reverbMix] of [[true, 0], [false, 100]] as const) {
    const expected = Buffer.from(baseline);
    expected[407] = Number(reverb);
    expected.writeUInt16LE(reverbMix, 410);
    writeExpectedChecksum(expected);
    const actual = buildPreset(base, { ...recipe(), reverb, reverbMix });
    assert.deepEqual(actual, expected);
    validateTemplate(actual);
  }
});

test('encodes toggles, cut off values, alternate models and name padding', () => {
  const sample = Buffer.from(base);
  sample[209] = 0;
  sample[275] = 0;
  sample.writeUInt16LE(1, 383);
  writeExpectedChecksum(sample);
  const input = recipe();
  input.name = 'A B';
  input.amp.master = 100;
  input.amp.treble = 0;
  input.cab = { model: 'UK Green 4x12', mic: 'Dyn57', lowCutHz: 0, highCutHz: 0 };
  input.delay = { enabled: false, mix: 100, feedback: 0, timeMs: 4000 };
  input.reverb = false;

  const actual = buildPreset(sample, input);
  assert.equal(actual.subarray(52, 62).toString('ascii'), 'A B\0\0\0\0\0\0\0');
  assert.equal(actual[49], sample[49]);
  assert.equal(actual[62], sample[62]);
  assert.equal(actual[209], 1);
  assert.equal(actual[275], 1);
  assert.equal(actual[374], 0);
  assert.equal(actual[407], 0);
  assert.deepEqual(actual.subarray(408, 440), sample.subarray(408, 440));
  for (const [offset, expected] of [
    [216, 100], [222, 0], [276, 25], [278, 1], [288, 0], [290, 1801],
    [377, 100], [379, 0], [381, 3980], [383, 0],
  ]) assert.equal(actual.readUInt16LE(offset), expected, `offset ${offset}`);
  validateTemplate(actual);

  input.cab = { ...input.cab, model: 'Black Twin 2x12', lowCutHz: 20, highCutHz: 2000 };
  input.delay.timeMs = 20;
  const lower = buildPreset(base, input);
  assert.equal(lower.readUInt16LE(276), 13);
  assert.equal(lower.readUInt16LE(288), 1);
  assert.equal(lower.readUInt16LE(290), 0);
  assert.equal(lower.readUInt16LE(381), 0);

  input.cab.lowCutHz = 2000;
  input.cab.highCutHz = 20000;
  const upper = buildPreset(base, input);
  assert.equal(upper.readUInt16LE(288), 1981);
  assert.equal(upper.readUInt16LE(290), 1800);
});

test('returns safe filenames and rejects invalid input at build time', () => {
  assert.equal(presetFilename(recipe()), 'Sweet_Lead.prst');
  assert.equal(presetFilename({ ...recipe(), name: 'Lead-2_A' }), 'Lead-2_A.prst');
  assert.equal(presetFilename({ ...recipe(), name: 'PRN' }), '_PRN.prst');
  const invalid = { ...recipe(), name: '../bad' };
  assert.throws(() => buildPreset(base, invalid), /name/);
  assert.throws(() => presetFilename(invalid), /name/);
});

const localTemplate = new URL('../presets/base.prst', import.meta.url);
test('accepts the local template when present', { skip: !existsSync(localTemplate) }, () => {
  const bytes = readFileSync(localTemplate);
  validateTemplate(bytes);
  validateTemplate(buildPreset(bytes, recipe()));
});

test('reproduces the captured Sweet Lead byte-for-byte from the original Guns export', { skip: !existsSync(localTemplate) }, (t) => {
  const guns = readFileSync(localTemplate);
  const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  // The local template is not tracked and may be another structurally compatible export.
  if (sha256(guns) !== '5525017d9ee6d6b45cfa9706c9d767002fd51de985e5f5808b14d0739a8ddae4') {
    t.skip('Original Guns export not installed');
    return;
  }
  assert.equal(sha256(buildPreset(guns, recipe())), '47a7dab3c4c46b8451fc7dae695c89eea28c143b756d3f2e8e3d99cad9cdf04d');
});
