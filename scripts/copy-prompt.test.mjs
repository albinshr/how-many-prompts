import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const source = fs.readFileSync(new URL('../server/src/index.mjs', import.meta.url), 'utf8');
const script = JSON.parse(source.match(/^const COPY_SCRIPT = (".*");$/m)[1]);

function setup(clipboard) {
  let click;
  let focused = false;
  let selected;
  const timers = new Map();
  let timerId = 0;
  const button = { hidden: true, dataset: {}, addEventListener: (_, handler) => { click = handler; } };
  const prompt = { textContent: 'Install how-many-prompts in this repository.', focus: () => { focused = true; } };
  const status = { textContent: '' };
  const elements = { 'copy-prompt': button, 'install-prompt': prompt, 'copy-status': status };
  const range = { selectNodeContents: node => { selected = node; } };
  const selection = { removeAllRanges() {}, addRange: value => { assert.equal(value, range); } };
  vm.runInNewContext(script, {
    document: { getElementById: id => elements[id], createRange: () => range },
    navigator: { clipboard },
    window: { getSelection: () => selection },
    setTimeout: handler => { timers.set(++timerId, handler); return timerId; },
    clearTimeout: id => timers.delete(id),
  });
  return { button, prompt, status, timers, click: () => click({ currentTarget: button }), focused: () => focused, selected: () => selected };
}

test('copy helper reveals its button and announces successful copies with one reset timer', async () => {
  const copied = [];
  const ui = setup({ writeText: async text => { copied.push(text); } });
  assert.equal(ui.button.hidden, false);
  await ui.click();
  assert.deepEqual(copied, [ui.prompt.textContent]);
  assert.equal(ui.status.textContent, 'Prompt copied.');
  assert.equal(ui.button.dataset.copied, '');
  await ui.click();
  assert.equal(ui.timers.size, 1);
  [...ui.timers.values()][0]();
  assert.equal(ui.button.dataset.copied, undefined);
  assert.equal(ui.status.textContent, '');
});

for (const [name, clipboard] of [
  ['unavailable', undefined],
  ['denied', { writeText: async () => { throw new Error('NotAllowedError'); } }],
]) {
  test(`copy helper selects the prompt and explains manual copying when clipboard is ${name}`, async () => {
    const ui = setup(clipboard);
    await ui.click();
    assert.equal(ui.focused(), true);
    assert.equal(ui.selected(), ui.prompt);
    assert.equal(ui.status.textContent, 'Copy unavailable. Select and copy the prompt.');
    assert.equal(ui.button.dataset.copied, undefined);
  });
}
