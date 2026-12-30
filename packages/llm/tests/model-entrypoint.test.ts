import { describe, expect, it } from 'vitest';
import * as model from '../src/model';
import { getModel, MissingApiKeyError } from '../src/providers';
import { generateText, streamText } from 'ai';

describe('narrow model execution entrypoint', () => {
  it('re-exports the same model factory, errors and SDK functions', () => {
    expect(model.getModel).toBe(getModel);
    expect(model.MissingApiKeyError).toBe(MissingApiKeyError);
    expect(model.generateText).toBe(generateText);
    expect(model.streamText).toBe(streamText);
  });

  it('does not expose the optional presence-tool registry', () => {
    expect(Object.keys(model).sort()).toEqual([
      'MissingApiKeyError', 'generateText', 'getModel', 'streamText',
    ]);
  });
});
