import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GEMINI_MODEL_PRIORITY,
  SMARTEST_GEMINI_MODEL_PRIORITY,
  getGeminiModelCandidates,
  getSmartestGeminiModelCandidates,
} from './gemini-models.js';

test('Gemini Flash models are tried before Flash-Lite fallbacks and exclude expensive Pro/4.x defaults', () => {
  assert.deepEqual(GEMINI_MODEL_PRIORITY, [
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
  ]);
  assert.ok(GEMINI_MODEL_PRIORITY.every((model) => model.includes('flash')));
  assert.ok(GEMINI_MODEL_PRIORITY.at(-1)?.includes('lite'));
});

test('Smartest Gemini models prioritize cost-effective Gemini Flash first for daily reports', () => {
  const models = getSmartestGeminiModelCandidates();
  assert.equal(models[0], 'gemini-3.8-flash');
  assert.ok(models.includes('gemini-3.6-flash'));
  assert.ok(models.includes('gemini-3.5-flash-lite'));
  assert.ok(models.every((model) => !model.includes('argon') && !model.includes('pro')));
});

test('configured models are appended once without replacing Flash-first priority order', () => {
  const models = getGeminiModelCandidates('custom-model, gemini-3.8-flash, custom-model');
  assert.equal(models[0], 'gemini-3.8-flash');
  assert.equal(models.at(-1), 'custom-model');
  assert.equal(models.filter((model) => model === 'custom-model').length, 1);
});
