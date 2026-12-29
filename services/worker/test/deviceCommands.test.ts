import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateCommand } from '../src/services/deviceCommandService';

test('commands: one plain line starting with $ (Astra) or # (EvolvSense ES models)', () => {
  assert.equal(validateCommand('$TEST'), '$TEST');
  assert.equal(validateCommand(' #STAT '), '#STAT');
  assert.equal(validateCommand('#MOVE=30#MOVE?'), '#MOVE=30#MOVE?');
  for (const bad of ['STAT', '#', '$', '#STAT\r\n#RESET', '#é', `#${'A'.repeat(200)}`, undefined]) assert.equal(validateCommand(bad), null);
});
