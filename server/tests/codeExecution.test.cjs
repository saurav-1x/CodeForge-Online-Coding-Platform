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

function fixtures(outputs = {}) {
  const calls = { judge: [], queries: 0, submissions: [], users: [] };
  const testCases = [
    { input: 'public input', output: '[0,1]', hidden: false },
    { input: 'hidden input', output: '[2,3]', hidden: true }
  ];
  const services = {
    '../services/judge0Service': {
      async submitAndWait(request) {
        calls.judge.push(JSON.parse(JSON.stringify(request)));
        return { status: { id: 3, description: 'Accepted' }, stdout: outputs[request.stdin] ?? '[0,1]' };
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
