import { describe, expect, it } from 'vitest';
import { merge3 } from '../src/wiki/diff';

describe('three-way merge (undo)', () => {
  it('undoes the latest edit exactly', () => {
    expect(merge3('a\nB\nc', 'a\nB\nc', 'a\nb\nc')).toBe('a\nb\nc');
  });
  it('undoes an older edit when later edits touched other lines', () => {
    // r1: a b c d e → r2 changes b → r3 changes e. Undo r2 against r3.
    expect(merge3('a\nB\nc\nd\ne', 'a\nB\nc\nd\nE', 'a\nb\nc\nd\ne')).toBe('a\nb\nc\nd\nE');
  });
  it('undoes additions and removals', () => {
    expect(merge3('a\nnew\nb\nc', 'a\nnew\nb\nc\nlater', 'a\nb\nc')).toBe('a\nb\nc\nlater');
    expect(merge3('a\nc', 'top\na\nc', 'a\nb\nc')).toBe('top\na\nb\nc');
  });
  it('treats changes to adjacent lines as a conflict, like diff3', () => {
    expect(merge3('a\nB\nc', 'a\nB\nC', 'a\nb\nc')).toBeNull();
  });
  it('refuses when a later edit changed the same lines', () => {
    expect(merge3('a\nB\nc', 'a\nBB\nc', 'a\nb\nc')).toBeNull();
  });
});
