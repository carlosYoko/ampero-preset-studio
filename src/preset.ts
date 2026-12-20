import { Buffer } from 'node:buffer';

export type Recipe = {
  name: string;
  fx2: { model: 'Off' | 'Green Drive' | 'Big Pie' | 'Face Fuzz' | 'Comprosso'; drive: number; tone: number; level: number };
  amp: { gain: number; presence: number; master: number; bass: number; middle: number; treble: number };
  cab: { model: 'UK Trad 4x12' | 'UK Green 4x12' | 'Black Twin 2x12'; mic: 'Dyn421' | 'Dyn57'; lowCutHz: number; highCutHz: number };
  fx3: { model: 'Off' | 'Aozora Chorus' | 'Pulser'; depth: number; rate: number; tone: number };
  delay: { enabled: boolean; mix: number; feedback: number; timeMs: number };
  reverb: boolean;
  reverbMix: number;
};

export type ToneMemory = { target: string; guitar: string };
export type GeneratedPreset = { recipe: Recipe; memory: ToneMemory };
export const maxTargetLength = 480;
export const maxGuitarLength = 240;

export const defaultRecipe: Recipe = {
  name: 'Sweet Lead',
  fx2: { model: 'Off', drive: 35, tone: 50, level: 50 },
  amp: { gain: 60, presence: 44, master: 50, bass: 42, middle: 66, treble: 50 },
  cab: { model: 'UK Trad 4x12', mic: 'Dyn421', lowCutHz: 80, highCutHz: 6700 },
  fx3: { model: 'Off', depth: 50, rate: 20, tone: 50 },
  delay: { enabled: true, mix: 16, feedback: 24, timeMs: 320 },
  reverb: true,
  reverbMix: 14,
};

// PRST stores the firmware's PC-encoded model IDs, not its internal algorithm indices.
const fx2Ids: Record<Exclude<Recipe['fx2']['model'], 'Off'>, number> = {
  'Green Drive': 0,
  'Big Pie': 4,
  'Face Fuzz': 5,
  Comprosso: 48,
};
const fx3Ids: Record<Exclude<Recipe['fx3']['model'], 'Off'>, number> = {
  'Aozora Chorus': 0,
  Pulser: 9,
};
const cabIds: Record<Recipe['cab']['model'], number> = {
  'UK Trad 4x12': 23,
  'UK Green 4x12': 25,
  'Black Twin 2x12': 13,
};
const micIds: Record<Recipe['cab']['mic'], number> = { Dyn421: 3, Dyn57: 1 };
// Require one non-space character; min/maxLength supply the name's byte limit.
const namePattern = '^ *[A-Za-z0-9_-][A-Za-z0-9 _-]*$';

const integer = (minimum: number, maximum: number) => ({ type: 'integer', minimum, maximum } as const);
const percent = integer(0, 100);
const bool = { type: 'boolean' } as const;
const off = { type: 'integer', enum: [0] } as const;
const strictObject = <T extends Record<string, unknown>>(properties: T) => ({
  type: 'object' as const,
  properties,
  required: Object.keys(properties),
  additionalProperties: false as const,
});

export const recipeSchema = strictObject({
  name: { type: 'string', pattern: namePattern, minLength: 1, maxLength: 10 } as const,
  fx2: strictObject({
    model: {
      type: 'string', enum: ['Off', ...Object.keys(fx2Ids)],
      description: 'Pre-amp effect: Green Drive overdrive, Big Pie or Face Fuzz fuzz, or Comprosso compression. Use Off when none serves the requested tone.',
    } as const,
    drive: { ...percent, description: 'Gain for Green Drive, fuzz for Face Fuzz, sustain for Big Pie or Comprosso.' },
    tone: { ...percent, description: 'Used only by Green Drive and Big Pie.' },
    level: { ...percent, description: 'Volume or compressor output.' },
  }),
  amp: strictObject({
    gain: percent, presence: percent, master: percent, bass: percent, middle: percent, treble: percent,
  }),
  cab: strictObject({
    model: { type: 'string', enum: Object.keys(cabIds) } as const,
    mic: { type: 'string', enum: Object.keys(micIds) } as const,
    lowCutHz: { description: 'Low cut in Hz, or 0 for off.', anyOf: [off, integer(20, 2000)] },
    highCutHz: { description: 'High cut in Hz (10 Hz increments), or 0 for off.', anyOf: [off, { ...integer(2000, 20000), multipleOf: 10 }] },
  }),
  fx3: strictObject({
    model: {
      type: 'string', enum: ['Off', ...Object.keys(fx3Ids)],
      description: 'Post-cab modulation: Aozora Chorus or Pulser tremolo. Use Off when modulation does not serve the requested tone.',
    } as const,
    depth: percent,
    rate: { ...percent, description: 'Free-running modulation rate (tempo sync off).' },
    tone: { ...percent, description: 'Used only by Aozora Chorus.' },
  }),
  delay: strictObject({ enabled: bool, mix: percent, feedback: percent, timeMs: integer(20, 4000) }),
  reverb: bool,
  reverbMix: { ...percent, description: 'Izumi reverb mix.' },
});

const toneMemorySchema = strictObject({
  target: { type: 'string', maxLength: maxTargetLength, description: 'Latest active tone or reference, or empty if unknown.' },
  guitar: { type: 'string', maxLength: maxGuitarLength, description: 'Only confirmed player guitar and pickup details, or empty if unknown or cleared.' },
} as const);
export const generatedPresetSchema = strictObject({ recipe: recipeSchema, memory: toneMemorySchema });

type Scalar =
  | { type: 'boolean' }
  | { type: 'string'; pattern?: string; minLength?: number; maxLength?: number; enum?: readonly string[] }
  | { type: 'integer'; minimum?: number; maximum?: number; multipleOf?: number; enum?: readonly number[] };
type Schema = Scalar | { anyOf: readonly Scalar[] } | { type: 'object'; properties: Record<string, Schema> };

function matches(value: unknown, schema: Scalar): boolean {
  switch (schema.type) {
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string'
        && (schema.minLength === undefined || value.length >= schema.minLength)
        && (schema.maxLength === undefined || value.length <= schema.maxLength)
        && (!schema.pattern || new RegExp(schema.pattern).test(value))
        && (!schema.enum || schema.enum.includes(value));
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
        && (schema.minimum === undefined || value >= schema.minimum)
        && (schema.maximum === undefined || value <= schema.maximum)
        && (schema.multipleOf === undefined || value % schema.multipleOf === 0)
        && (!schema.enum || schema.enum.includes(value));
  }
}

function invalid(path: string, detail: string): never {
  throw new TypeError(`Receta no válida: ${path} ${detail}.`);
}

function parseValue(value: unknown, schema: Schema, path: string): unknown {
  if ('anyOf' in schema) {
    if (!schema.anyOf.some((option) => matches(value, option))) invalid(path, 'tiene un valor no admitido');
    return value;
  }
  if (schema.type !== 'object') {
    if (!matches(value, schema)) invalid(path, 'tiene un valor no admitido');
    return value;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid(path, 'debe ser un objeto');

  const entries = Object.entries(schema.properties);
  for (const key of Reflect.ownKeys(value)) {
    if (!Object.hasOwn(schema.properties, key)) invalid(`${path}.${String(key)}`, 'no está permitido');
  }
  return Object.fromEntries(entries.map(([key, child]) => {
    const childPath = `${path}.${key}`;
    if (!Object.hasOwn(value, key)) invalid(childPath, 'es obligatorio');
    return [key, parseValue((value as Record<string, unknown>)[key], child, childPath)];
  }));
}

export function parseRecipe(value: unknown): Recipe {
  return parseValue(value, recipeSchema, 'recipe') as Recipe;
}

function cleanMemory(memory: ToneMemory): ToneMemory {
  return { target: memory.target.trim(), guitar: memory.guitar.trim() };
}

export function parseToneMemory(value: unknown): ToneMemory {
  return cleanMemory(parseValue(value, toneMemorySchema, 'memory') as ToneMemory);
}

export function parseGeneratedPreset(value: unknown): GeneratedPreset {
  const { recipe, memory } = parseValue(value, generatedPresetSchema, 'output') as GeneratedPreset;
  return { recipe, memory: cleanMemory(memory) };
}

const SIZE = 510;
const CHECKSUM_OFFSET = SIZE - 2;
const NAME_OFFSET = 52;
const NAME_BYTES = 10;
const FX2_ON = 176;
const AMP_ON = 209;
const CAB_ON = 275;
const CAB_ID = 276;
const FX3_ON = 341;
const DELAY_ON = 374;
const REVERB_ON = 407;
const REVERB_MIX = 410;
const UNMANAGED_FLAGS = [143, 242, 308]; // FX1, NR, EQ
const EFFECT_FLAGS = [...UNMANAGED_FLAGS, FX2_ON, AMP_ON, CAB_ON, FX3_ON, DELAY_ON, REVERB_ON];
const SIGNAL_ORDER_OFFSET = 458;
const CANONICAL_SIGNAL_ORDER = [0, 1, 2, 3, 4, 5, 6, 7, 8];
const EFFECT_PARAMETER_SLOTS = 15;
const EMPTY_PARAMETER = 0x0800;

function checksum(bytes: Buffer): number {
  let sum = 0;
  for (const byte of bytes.subarray(0, CHECKSUM_OFFSET)) sum += byte;
  return sum & 0xff;
}

export function validateTemplate(base: Buffer): void {
  if (!Buffer.isBuffer(base) || base.length !== SIZE) throw new Error('Plantilla no válida: se esperaba un PRST de 510 bytes.');
  if (base.toString('latin1', 0, 4) !== 'TSRP' || base.toString('latin1', 40, 44) !== 'MRAP') {
    throw new Error('Plantilla no válida: se esperaban las marcas TSRP y MRAP.');
  }
  // The three lengths in the captured format end immediately before byte 507.
  if (base.readUInt32LE(4) !== 499 || base.readUInt32LE(32) !== 40
    || base.readUInt32LE(36) !== 467 || base.readUInt32LE(44) !== 459) {
    throw new Error('Plantilla no válida: los campos de longitud del PRST no coinciden.');
  }
  const sum = checksum(base);
  if (base[CHECKSUM_OFFSET] !== (sum >> 4) || base[CHECKSUM_OFFSET + 1] !== (sum & 0x0f)) {
    throw new Error('Plantilla no válida: la suma de comprobación no coincide.');
  }
  if (EFFECT_FLAGS.some((offset) => base[offset] !== 0 && base[offset] !== 1)) {
    throw new Error('Plantilla no válida: los indicadores de activación deben ser binarios.');
  }
  if (UNMANAGED_FLAGS.some((offset) => base[offset] !== 0)) {
    throw new Error('Plantilla no válida: FX1, NR y EQ deben estar desactivados.');
  }
  if (CANONICAL_SIGNAL_ORDER.some((id, i) => base.readUInt16LE(SIGNAL_ORDER_OFFSET + i * 2) !== id)) {
    throw new Error('Plantilla no válida: los bloques deben seguir el orden original de la cadena de señal.');
  }
  if (base.readUInt16LE(210) !== 63 || !Object.values(cabIds).includes(base.readUInt16LE(CAB_ID))
    || base.readUInt16LE(375) !== 4 || base.readUInt16LE(408) !== 5) {
    throw new Error('Plantilla no válida: se esperaba el amplificador Marshell 800, una pantalla compatible, el retardo Mag Eko y la reverberación Izumi.');
  }
}

function writeOptionalEffect(result: Buffer, offset: number, effect?: { id: number; parameters: readonly number[] }): void {
  result[offset] = effect === undefined ? 0 : 1;
  // Bypass leaves the template's model and parameter words intact.
  if (!effect) return;
  result.writeUInt16LE(effect.id, offset + 1);
  for (let slot = 0; slot < EFFECT_PARAMETER_SLOTS; slot++) {
    result.writeUInt16LE(effect.parameters[slot] ?? EMPTY_PARAMETER, offset + 3 + 2 * slot);
  }
}

export function buildPreset(base: Buffer, recipe: Recipe): Buffer {
  validateTemplate(base);
  const { name, fx2, amp, cab, fx3, delay, reverb, reverbMix } = parseRecipe(recipe);
  const result = Buffer.from(base);
  result.fill(0, NAME_OFFSET, NAME_OFFSET + NAME_BYTES);
  result.write(name, NAME_OFFSET, NAME_BYTES, 'ascii');

  writeOptionalEffect(result, FX2_ON, fx2.model === 'Off' ? undefined : {
    id: fx2Ids[fx2.model],
    parameters: fx2.model === 'Face Fuzz' || fx2.model === 'Comprosso'
      ? [fx2.drive, fx2.level]
      : [fx2.drive, fx2.tone, fx2.level],
  });

  result[AMP_ON] = 1;
  result.writeUInt16LE(amp.gain, 212);
  result.writeUInt16LE(amp.presence, 214);
  result.writeUInt16LE(amp.master, 216);
  result.writeUInt16LE(amp.bass, 218);
  result.writeUInt16LE(amp.middle, 220);
  result.writeUInt16LE(amp.treble, 222);

  result[CAB_ON] = 1;
  result.writeUInt16LE(cabIds[cab.model], CAB_ID);
  result.writeUInt16LE(micIds[cab.mic], 278);
  // The Sweet Lead capture changes only Y; leave volume, X and Z in the template.
  result.writeUInt16LE(35, 284);
  result.writeUInt16LE(cab.lowCutHz === 0 ? 0 : cab.lowCutHz - 19, 288);
  result.writeUInt16LE(cab.highCutHz === 0 ? 1801 : (cab.highCutHz - 2000) / 10, 290);

  writeOptionalEffect(result, FX3_ON, fx3.model === 'Off' ? undefined : {
    id: fx3Ids[fx3.model],
    // Free-running rate: Sync is off, after Tone for Aozora Chorus and after Rate for Pulser.
    parameters: fx3.model === 'Aozora Chorus' ? [fx3.depth, fx3.rate, fx3.tone, 0] : [fx3.depth, fx3.rate, 0],
  });

  result[DELAY_ON] = Number(delay.enabled);
  result.writeUInt16LE(delay.mix, 377);
  result.writeUInt16LE(delay.feedback, 379);
  result.writeUInt16LE(delay.timeMs - 20, 381);
  result.writeUInt16LE(0, 383); // No tempo sync: time is in milliseconds.
  result[REVERB_ON] = Number(reverb);
  result.writeUInt16LE(reverbMix, REVERB_MIX);

  const sum = checksum(result);
  result[CHECKSUM_OFFSET] = sum >> 4;
  result[CHECKSUM_OFFSET + 1] = sum & 0x0f;
  return result;
}

export function presetFilename(recipe: Recipe): string {
  const { name } = parseRecipe(recipe);
  const stem = name.replaceAll(' ', '_');
  // Windows treats these device names as reserved, even with an extension.
  const prefix = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(stem) ? '_' : '';
  return `${prefix}${stem}.prst`;
}
