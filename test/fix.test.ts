// fixOf: the engine's `fix` read back from an error's raw response.
import { AppwriteException } from 'appwrite';
import { AppwriteException as NodeAppwriteException } from 'node-appwrite';
import { describe, expect, test } from 'vitest';
import { fixOf, ZarpaError } from '../src/index.js';

const FIX = {
  id: 'set_server_api_key',
  kind: 'set_variable',
  summary: 'Set SERVER_API_KEY in .env.local',
  names: ['SERVER_API_KEY'],
  file: '.env.local',
};

function body(fix: unknown) {
  return JSON.stringify({ message: 'The key is missing.', code: 401, type: 'general_unauthorized_scope', version: '1.0.0', fix });
}

describe('fixOf', () => {
  test('fixOf_reads_fix_from_appwrite_exception_response', () => {
    const err = new AppwriteException('The key is missing.', 401, 'general_unauthorized_scope', body(FIX));
    expect(fixOf(err)).toEqual(FIX);
    // node-appwrite keeps the body the same way.
    expect(fixOf(new NodeAppwriteException('x', 429, 'general_rate_limit_exceeded', body({ id: 'wait', kind: 'retry_after', summary: 'Wait', retryAfter: 30 })))).toEqual({
      id: 'wait',
      kind: 'retry_after',
      summary: 'Wait',
      retryAfter: 30,
    });
    // A plain object with `response` (another copy of appwrite), as text or as an object.
    expect(fixOf({ message: 'x', response: body(FIX) })).toEqual(FIX);
    expect(fixOf({ response: JSON.parse(body(FIX)) })).toEqual(FIX);
    // A ZarpaError wrapping the exception.
    expect(fixOf(new ZarpaError('access.set: failed', { status: 401, cause: new AppwriteException('x', 401, 't', body(FIX)) }))).toEqual(FIX);
    // Every kind and optional field.
    const full = { id: 'approve', kind: 'wait_approval', summary: 'Ask an owner', command: 'zarpa approvals', url: 'https://console.zarpa.test/a/1', approvalId: 'apr_1' };
    expect(fixOf(new AppwriteException('x', 403, 't', body(full)))).toEqual(full);
    for (const kind of ['run', 'edit_file', 'set_variable', 'wait_approval', 'console', 'upgrade_plan', 'retry_after', 'relogin']) {
      expect(fixOf({ response: body({ id: 'a1', kind, summary: 's' }) })?.kind).toBe(kind);
    }
  });

  test('fixOf_null_for_errors_without_fix_or_non_appwrite_errors', () => {
    expect(fixOf(new AppwriteException('x', 404, 'document_not_found', JSON.stringify({ message: 'x', code: 404, type: 'document_not_found', version: '1' })))).toBeNull();
    expect(fixOf(new AppwriteException('x'))).toBeNull(); // empty response
    expect(fixOf(new AppwriteException('x', 502, '', '<html>Bad gateway</html>'))).toBeNull();
    expect(fixOf(new Error('boom'))).toBeNull();
    expect(fixOf(new ZarpaError('plain'))).toBeNull();
    for (const v of [null, undefined, 'error', 42, [], {}, { response: 7 }, { response: '[1,2]' }, { response: 'null' }]) {
      expect(fixOf(v)).toBeNull();
    }
  });

  test('fixOf_ignores_malformed_fix', () => {
    const bad: unknown[] = [
      null,
      'set_variable',
      [],
      { kind: 'run', summary: 's' }, // no id
      { id: 'Set-Key', kind: 'run', summary: 's' }, // not snake_case
      { id: '1abc', kind: 'run', summary: 's' },
      { id: 'a'.repeat(65), kind: 'run', summary: 's' },
      { id: 'a', kind: 'delete_everything', summary: 's' },
      { id: 'a', kind: 'run', summary: '' },
      { id: 'a', kind: 'run', summary: '   ' },
      { id: 'a', kind: 'run' },
      { id: 'a', kind: 'run', summary: 's', command: ['rm'] },
      { id: 'a', kind: 'set_variable', summary: 's', names: 'SERVER_API_KEY' },
      { id: 'a', kind: 'set_variable', summary: 's', names: ['A', 1] },
      { id: 'a', kind: 'retry_after', summary: 's', retryAfter: -1 },
      { id: 'a', kind: 'retry_after', summary: 's', retryAfter: 1.5 },
      { id: 'a', kind: 'retry_after', summary: 's', retryAfter: '30' },
    ];
    for (const fix of bad) {
      expect(fixOf(new AppwriteException('x', 400, 't', body(fix)))).toBeNull();
    }
    // Unknown keys are dropped, not passed through.
    const got = fixOf({ response: body({ ...FIX, html: '<b>x</b>', __proto__x: 1 }) });
    expect(got).toEqual(FIX);
    expect(Object.keys(got!).sort()).toEqual(['file', 'id', 'kind', 'names', 'summary']);
  });
});
