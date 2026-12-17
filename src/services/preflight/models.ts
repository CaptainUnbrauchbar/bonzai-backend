// Canonical Bambu Lab printer model identifiers for comparing a `.gcode.3mf` file against the real printer.
//
// `slice_info.config` writes internal model codes (`N7` for the P2S), while `project_settings.config` and
// `get_version`'s `ota` module report product names (`Bambu Lab P2S`). Both normalise to the same canonical key.

type ModelEntry = {
  id: string;
  name: string;
  aliases: readonly string[];
};

const KNOWN_MODELS: readonly ModelEntry[] = [
  { id: 'N7', name: 'Bambu Lab P2S', aliases: ['n7', 'bambu lab p2s', 'p2s'] },
  { id: 'C11', name: 'Bambu Lab P1P', aliases: ['c11', 'bambu lab p1p', 'p1p'] },
  { id: 'C12', name: 'Bambu Lab P1S', aliases: ['c12', 'bambu lab p1s', 'p1s'] },
  {
    id: 'BL-P001',
    name: 'Bambu Lab X1 Carbon',
    aliases: ['bl-p001', 'bambu lab x1 carbon', 'x1 carbon', 'x1c'],
  },
  { id: 'BL-P002', name: 'Bambu Lab X1', aliases: ['bl-p002', 'bambu lab x1', 'x1'] },
  { id: 'C13', name: 'Bambu Lab X1E', aliases: ['c13', 'bambu lab x1e', 'x1e'] },
  { id: 'N2S', name: 'Bambu Lab A1', aliases: ['n2s', 'bambu lab a1', 'a1'] },
  { id: 'N1', name: 'Bambu Lab A1 mini', aliases: ['n1', 'bambu lab a1 mini', 'a1 mini'] },
  { id: 'O1D', name: 'Bambu Lab H2D', aliases: ['o1d', 'bambu lab h2d', 'h2d'] },
];

const MODEL_LOOKUP = new Map<string, ModelEntry>();
for (const entry of KNOWN_MODELS) {
  for (const alias of entry.aliases) MODEL_LOOKUP.set(alias, entry);
}

export type CanonicalModel = {
  /** Comparable canonical key (the model id when known, else lower-cased trimmed text). */
  key: string;
  /** Human-readable name for error messages (e.g. `Bambu Lab P2S`). */
  label: string;
};

/**
 * Resolves a printer model from an optional model id (`N7`) and/or display name (`Bambu Lab P2S`).
 * Prefers the known id when both are supplied; preserves unknown values so a mismatch still fails cleanly.
 */
export function canonicalPrinterModel(
  modelId: string | null | undefined,
  modelName: string | null | undefined = null,
): CanonicalModel | null {
  for (const raw of [modelId, modelName]) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed === '') continue;
    const known = MODEL_LOOKUP.get(trimmed.toLowerCase());
    if (known) return { key: known.id, label: known.name };
  }
  const fallback = (modelName?.trim() || modelId?.trim() || '').trim();
  return fallback === '' ? null : { key: fallback.toLowerCase(), label: fallback };
}
