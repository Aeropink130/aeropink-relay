import type { ConfigOption } from '../acp/updates.js';

export interface ModelView {
  available: boolean;
  lines: string[];
}

export type ModelCommand =
  | { action: 'show'; lines: string[] }
  | { action: 'unavailable' }
  | { action: 'set'; configId: string; value: string }
  | { action: 'reject'; message: string };

function modelOptions(options: readonly ConfigOption[]): ConfigOption[] {
  return options.filter((option) => option.category === 'model' || option.id === 'model');
}

function effortOptions(options: readonly ConfigOption[]): ConfigOption[] {
  return options.filter((option) => option.category === 'thought_level' || option.id === 'thought_level');
}

export function describeModels(options: readonly ConfigOption[]): ModelView {
  const models = modelOptions(options);
  const efforts = effortOptions(options);
  if (models.length === 0 && efforts.length === 0) {
    return { available: false, lines: ['Modelos: no disponibles. El agente no anunció opciones estructuradas.'] };
  }
  const lines = ['Modelos y esfuerzo anunciados por el agente:'];
  for (const option of models) {
    lines.push(`${option.name}: ${option.currentValue ?? 'sin valor'}`);
    for (const choice of option.choices) {
      lines.push(`- ${choice.value} ${choice.name}`);
    }
  }
  for (const option of efforts) {
    lines.push(`Esfuerzo de razonamiento (${option.name}): ${option.currentValue ?? 'sin valor'}`);
    for (const choice of option.choices) {
      lines.push(`- ${choice.value} ${choice.name}`);
    }
  }
  lines.push('Estas cifras no son consumo facturable.');
  return { available: true, lines };
}

export function planModelChange(args: string, options: readonly ConfigOption[]): ModelCommand {
  const view = describeModels(options);
  const trimmed = args.trim();
  if (!view.available) {
    return { action: 'unavailable' };
  }
  if (trimmed.length === 0) {
    return { action: 'show', lines: view.lines };
  }
  const models = modelOptions(options);
  const option = models[0];
  if (!option) {
    return { action: 'reject', message: 'El agente anunció esfuerzo de razonamiento, pero no un selector de modelo.' };
  }
  const choice = option.choices.find((item) => item.value === trimmed || item.name === trimmed);
  if (!choice) {
    return { action: 'reject', message: 'Ese modelo no está entre las opciones anunciadas.' };
  }
  return { action: 'set', configId: option.id, value: choice.value };
}

export function parseStoredConfig(value: string | null): ConfigOption[] {
  if (!value || value.length > 8_000) {
    return [];
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    const options: ConfigOption[] = [];
    for (const row of parsed) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        continue;
      }
      const item = row as Partial<ConfigOption>;
      if (typeof item.id !== 'string' || typeof item.name !== 'string' || item.id.length === 0 || item.id.length > 80) {
        continue;
      }
      const choices = Array.isArray(item.choices)
        ? item.choices.filter((choice): choice is ConfigOption['choices'][number] => Boolean(
          choice && typeof choice.value === 'string' && typeof choice.name === 'string',
        )).slice(0, 40)
        : [];
      options.push({
        id: item.id,
        name: item.name,
        category: typeof item.category === 'string' ? item.category : null,
        currentValue: typeof item.currentValue === 'string' ? item.currentValue : null,
        choices,
      });
      if (options.length >= 40) {
        break;
      }
    }
    return options;
  } catch {
    return [];
  }
}

export function setConfigParams(sessionId: string, configId: string, value: string): { sessionId: string; configId: string; value: string } {
  return { sessionId, configId, value };
}
