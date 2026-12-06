import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProgress } from '../src/progress.mjs';

test('begin/step/percent/finish 计算并命中 0 与 100 边界', () => {
  const p = createProgress();
  const blank = p.state();
  assert.equal(blank.phase, '');
  assert.equal(blank.total, 0);
  assert.equal(blank.done, 0);
  assert.equal(blank.percent, 0);

  // 总量为 0 时保持 0，不越界
  p.begin(0);
  const zero = p.state();
  assert.equal(zero.phase, '');
  assert.equal(zero.total, 0);
  assert.equal(zero.done, 0);
  assert.equal(zero.percent, 0);
  p.step(1);
  assert.equal(p.state().percent, 0);

  p.begin(10);
  p.step(3);
  assert.equal(p.state().total, 10);
  assert.equal(p.state().done, 3);
  assert.equal(p.state().percent, 30);

  // 超过总量后截断到 100
  p.step(8);
  assert.equal(p.state().done, 10);
  assert.equal(p.state().percent, 100);

  // 完成后不再增量
  p.step(5);
  assert.equal(p.state().done, 10);
  assert.equal(p.state().percent, 100);

  p.finish('已完成');
  assert.equal(p.state().percent, 100);
  assert.equal(p.state().message, '已完成');
});

test('相同总量的 begin 只刷新阶段与消息，不清零进度', () => {
  const p = createProgress();
  p.begin(10, { phase: 'backup', message: '正在写入…' });
  p.step(4);
  assert.equal(p.state().percent, 40);

  p.begin(10, { phase: '验证', message: '正在校验…' });
  assert.equal(p.state().done, 4);
  assert.equal(p.state().percent, 40);
  assert.equal(p.state().phase, '验证');
  assert.equal(p.state().message, '正在校验…');

  p.finish();
  assert.equal(p.state().percent, 100);
  p.step(100);
  assert.equal(p.state().percent, 100);
});
