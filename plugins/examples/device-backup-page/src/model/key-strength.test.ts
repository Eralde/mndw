import {describe, expect, it} from 'vitest';
import {VALIDATE_REPLIES} from '../test-support/validate-replies';
import {decodeStrength} from './key-strength';

describe('the router\'s verdict on a key', () => {
  it('reads the strength, the reason and the limits as the router gave them', () => {
    expect(decodeStrength(VALIDATE_REPLIES.tooShort)).toEqual({
      strength: 'low',
      reason: 'too-short',
      required: 8,
      recommended: 15,
      maximum: 64,
    });
    expect(decodeStrength(VALIDATE_REPLIES.good)).toEqual({
      strength: 'good',
      reason: null,
      required: null,
      recommended: null,
      maximum: null,
    });
  });

  it.each([[undefined], [null], ['good'], [[]], [{}], [{strength: 'excellent'}], [{strength: 3}]])(
    'does not take %j for a verdict',
    (answer) => {
      expect(decodeStrength(answer)).toBeNull();
    },
  );

  it('keeps a reason it does not know, so the page can say it in general words', () => {
    expect(decodeStrength({strength: 'low', reason: 'new-rule'})?.reason).toBe('new-rule');
  });
});
