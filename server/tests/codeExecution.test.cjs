const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Load the real controller with isolated dependencies. No Judge0 requests,
// database connections, credentials or submitted programs are executed.
function loadController(filename, mocks) {
  const file = path.join(__dirname, '..', 'controllers', filename);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module,
    require(name) {
      assert.ok(Object.hasOwn(mocks, name), `Unexpected dependency: ${name}`);
      return mocks[name];
    },
    console: { error() {} }
  }, { filename: file });
  return module.exports;
}

function response() {
  return {
    statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = JSON.parse(JSON.stringify(value)); return this; }
  };
}

function fixtures(outputs = {}, executionResults = {}, cases) {
  const calls = { judge: [], queries: 0, submissions: [], users: [] };
  const testCases = cases ?? [
    { input: 'public input', output: '[0,1]', hidden: false },
    { input: 'hidden input', output: '[2,3]', hidden: true }
  ];
  const services = {
    '../services/judge0Service': {
      async submitAndWait(request) {
        calls.judge.push(JSON.parse(JSON.stringify(request)));
        return executionResults[request.stdin] ?? { status: { id: 3, description: 'Accepted' }, stdout: outputs[request.stdin] ?? '[0,1]' };
      }
    },
    '../models/Problem': {
      async findOne() { calls.queries++; return { _id: 'problem-1', testCases }; }
    },
    '../models/Submission': {
      async create(value) { calls.submissions.push(JSON.parse(JSON.stringify(value))); }
    },
    '../models/User': {
      async findByIdAndUpdate(id, update) { calls.users.push(JSON.parse(JSON.stringify(update))); }
    }
  };
  return { calls,
    run: loadController('codeController.js', services).runCode,
    submit: loadController('submissionController.js', services).submitCode };
}

const user = { _id: 'dummy-user' };
const validBody = { source_code: 'print("example")', language_id: 71, problem_id: 'two-sum' };

test('Run rejects missing, blank or non-string programs without calling Judge0', async () => {
  for (const body of [undefined, {}, {source_code: ''}, {source_code: '  \n'}, {source_code: 42}, {source_code: {}}]) {
    const { run, calls } = fixtures();
    const res = response();
    await run({ body: body && { language_id: 71, ...body } }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.equal(calls.judge.length, 0);
  }
});

test('Submit rejects missing, blank or non-string programs before any database or Judge0 operation', async () => {
  for (const body of [undefined, {}, {source_code: ''}, {source_code: '\t'}, {source_code: 42}, {source_code: []}]) {
    const { submit, calls } = fixtures();
    const res = response();
    await submit({ user, body: body && { language_id: 71, problem_id: 'two-sum', ...body } }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.equal(calls.queries, 0);
    assert.equal(calls.judge.length, 0);
    assert.equal(calls.submissions.length, 0);
  }
});

test('Run passes valid source and stdin through to the judge', async () => {
  const { run, calls } = fixtures({ 'sample input': 'answer' });
  const res = response();
  await run({ body: { ...validBody, stdin: 'sample input' } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(calls.judge, [{ source_code: validBody.source_code, language_id: 71, stdin: 'sample input' }]);
  assert.equal(res.body.result.stdout, 'answer');
});

test('Submit accepts correct output on both cases and saves the solved problem', async () => {
  const { submit, calls } = fixtures({ 'public input': ' [0, 1] ', 'hidden input': '[2,3]' });
  const res = response();
  await submit({ user, body: validBody }, res);
  assert.equal(res.body.status, 'Accepted');
  assert.equal(res.body.passedTests, 2);
  assert.equal(calls.submissions[0].totalTests, 2);
  assert.deepEqual(calls.users, [{ $addToSet: { solvedProblems: 'problem-1' } }]);
  assert.deepEqual(res.body.testResults[1], { passed: true, hidden: true });
});

test('Submit reports wrong output without exposing hidden expected or actual values', async () => {
  const { submit, calls } = fixtures({ 'public input': 'wrong', 'hidden input': 'wrong' });
  const res = response();
  await submit({ user, body: validBody }, res);
  assert.equal(res.body.status, 'Wrong Answer');
  assert.equal(res.body.passedTests, 0);
  assert.deepEqual(res.body.testResults[0], { passed: false, hidden: false, expected: '[0,1]', actual: 'wrong' });
  assert.deepEqual(res.body.testResults[1], { passed: false, hidden: true });
  assert.deepEqual(calls.users, [{ $addToSet: { attemptedProblems: 'problem-1' } }]);
});

test('Public problem detail retains visible samples but omits hidden test cases', async () => {
  const data = {
    _id: 'dummy-problem', slug: 'two-sum', title: 'Two Sum',
    examples: [{ input: 'example', output: 'answer' }],
    starterCode: { python: '# starter' },
    testCases: [
      { input: 'visible sample', output: 'visible answer', hidden: false },
      { input: 'PRIVATE_TEST_INPUT', output: 'PRIVATE_TEST_OUTPUT', hidden: true }
    ]
  };
  const queries = [];
  const clone = () => JSON.parse(JSON.stringify(data));
  const controller = loadController('problemController.js', {
    mongoose: { isValidObjectId: () => false },
    '../models/Problem': {
      async findOne(query) {
        queries.push(JSON.parse(JSON.stringify(query)));
        return { toObject: clone, toJSON: clone };
      }
    }
  });
  const res = response();
  await controller.getProblemById({ params: { id: 'two-sum' } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(queries, [{ slug: 'two-sum' }]);
  assert.deepEqual(res.body.problem.testCases, [data.testCases[0]]);
  assert.deepEqual(res.body.problem.examples, data.examples);
  assert.deepEqual(res.body.problem.starterCode, data.starterCode);
  assert.equal(data.testCases.length, 2);
});

test('Submit keeps hidden execution diagnostics out of the response and saved error', async () => {
  const hiddenDiagnostic = 'DUMMY_PRIVATE_DIAGNOSTIC';
  const { submit, calls } = fixtures({}, {
    'hidden input': { status: { id: 11, description: 'Runtime Error (NZEC)' }, stderr: hiddenDiagnostic }
  });
  const res = response();
  await submit({ user, body: validBody }, res);
  const generic = 'Execution failed on a hidden test case.';
  assert.equal(res.body.status, 'Runtime Error (NZEC)');
  assert.equal(res.body.passedTests, 1);
  assert.equal(res.body.message, generic);
  assert.deepEqual(res.body.testResults[1], { passed: false, hidden: true, error: generic });
  assert.equal(calls.submissions[0].error, generic);
  assert.doesNotMatch(JSON.stringify(res.body), /DUMMY_PRIVATE_DIAGNOSTIC/);
  assert.doesNotMatch(JSON.stringify(calls.submissions), /DUMMY_PRIVATE_DIAGNOSTIC/);
});

test('Submit still shows diagnostics for visible cases', async () => {
  const { submit } = fixtures({ 'hidden input': '[2,3]' }, {
    'public input': { status: { id: 11, description: 'Runtime Error (NZEC)' }, stderr: 'visible error details' }
  });
  const res = response();
  await submit({ user, body: validBody }, res);
  assert.equal(res.body.message, 'visible error details');
  assert.equal(res.body.testResults[0].error, 'visible error details');
  assert.equal(res.body.passedTests, 1);
});

test('Submit does not accept altered whitespace or punctuation inside quoted values', async () => {
  const cases = [{ input: 'dummy sample', output: '["a  b","x : y"]', hidden: false }];
  const { submit, calls } = fixtures({ 'dummy sample': '["a b","x:y"]' }, {}, cases);
  const res = response();
  await submit({ user, body: validBody }, res);
  assert.equal(res.body.status, 'Wrong Answer');
  assert.equal(res.body.passedTests, 0);
  assert.equal(calls.submissions[0].status, 'Wrong Answer');
});

test('Submit still ignores structural formatting around quoted values and respects escaped quotes', async () => {
  const values = ['a  b', 'x : y', 'quote " and \\\\ slash'];
  const cases = [{ input: 'dummy sample', output: JSON.stringify(values), hidden: false }];
  const { submit } = fixtures({ 'dummy sample': JSON.stringify(values, null, 2) + '\n' }, {}, cases);
  const res = response();
  await submit({ user, body: validBody }, res);
  assert.equal(res.body.status, 'Accepted');
  assert.equal(res.body.passedTests, 1);
});

test('Submit rejects a changed string even after an escaped quote', async () => {
  const cases = [{ input: 'dummy sample', output: JSON.stringify(['quote " two  spaces']), hidden: false }];
  const { submit } = fixtures({ 'dummy sample': JSON.stringify(['quote " two spaces']) }, {}, cases);
  const res = response();
  await submit({ user, body: validBody }, res);
  assert.equal(res.body.status, 'Wrong Answer');
});

test('Run rejects non-text stdin without contacting the execution service', async () => {
  for (const stdin of [0, false, 123, [], {}, ['input']]) {
    const { run, calls } = fixtures();
    const res = response();
    await run({ body: { ...validBody, stdin } }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(calls.judge.length, 0);
  }
});

test('Run accepts omitted and empty stdin as well as an exact multiline string', async () => {
  for (const stdin of [undefined, null, '', '1\n  2\n']) {
    const { run, calls } = fixtures();
    const res = response();
    await run({ body: { ...validBody, stdin } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(calls.judge[0].stdin, stdin ?? '');
  }
});

test('Run and Submit reject malformed language IDs before invoking external services', async () => {
  for (const language_id of [[71], {}, null, true, ' 71 ', '0x47', '71.0']) {
    const { run, submit, calls } = fixtures();
    for (const handler of [run, submit]) {
      const res = response();
      await handler({ user, body: { ...validBody, language_id } }, res);
      assert.equal(res.statusCode, 400);
    }
    assert.equal(calls.judge.length, 0);
    assert.equal(calls.queries, 0);
  }
});

test('Submit rejects missing or non-string problem identifiers before database lookup', async () => {
  for (const problem_id of [undefined, null, '', '  ', 42, ['two-sum'], {}]) {
    const { submit, calls } = fixtures();
    const res = response();
    await submit({ user, body: { ...validBody, problem_id } }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(calls.queries, 0);
    assert.equal(calls.judge.length, 0);
  }
});

test('Run and Submit still accept supported numeric-string language IDs', async () => {
  const { run, submit, calls } = fixtures({ 'hidden input': '[2,3]' });
  for (const handler of [run, submit]) {
    const res = response();
    await handler({ user, body: { ...validBody, language_id: '71' } }, res);
    assert.equal(res.statusCode, 200);
  }
  assert.ok(calls.judge.every(request => request.language_id === 71));
});
