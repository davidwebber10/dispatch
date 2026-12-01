import { describe, it, expect } from 'vitest';
import { answersFor, matchPick, questionsOf, spokenQuestion, type VoiceQuestion } from './question.js';

const color: VoiceQuestion = {
  question: 'Which color should the button use?', header: 'Color', multiSelect: false,
  options: [
    { label: 'Accent purple', description: 'The brand color.' },
    { label: 'Neutral gray' },
    { label: 'Status red', description: 'Only for danger.' },
  ],
};

const checks: VoiceQuestion = {
  question: 'Which checks should run?', multiSelect: true,
  options: [{ label: 'Unit tests' }, { label: 'Type check' }, { label: 'Bundle size' }],
};

describe('questionsOf: the questions of a neutral target card', () => {
  it('gives the questions of a question card', () => {
    expect(questionsOf({ kind: 'question', id: 'r1', questions: [color] })).toEqual([color]);
  });

  it('gives no questions for an approval card or nothing', () => {
    expect(questionsOf(null)).toEqual([]);
    expect(questionsOf({ kind: 'approval', id: 'r', tool: 'Bash', summary: 'ls' })).toEqual([]);
  });
});

describe('spokenQuestion: a card as the voice says it', () => {
  it('names the question and numbers the options', () => {
    const s = spokenQuestion(color);
    expect(s).toContain('Which color should the button use?');
    expect(s).toMatch(/1: Accent purple/);
    expect(s).toMatch(/2: Neutral gray/);
    expect(s).toMatch(/3: Status red/);
  });

  it('says when more than one option can be picked', () => {
    expect(spokenQuestion(checks)).toMatch(/more than one/i);
    expect(spokenQuestion(color)).not.toMatch(/more than one/i);
  });

  it('scrubs code, paths and links out of the question and the options', () => {
    const s = spokenQuestion({ question: 'Change /Users/david/app/src/index.ts or see https://example.com/x?', multiSelect: false, options: [{ label: 'Edit `src/a.ts`' }, { label: 'Leave it' }] });
    expect(s).not.toMatch(/https?:|index\.ts|\/Users/);
    expect(s).toContain('Leave it');
  });
});

describe('matchPick: which option a spoken answer names', () => {
  it('finds an option by its number or an ordinal word', () => {
    expect(matchPick(color, 'the second one')).toEqual(['Neutral gray']);
    expect(matchPick(color, 'number three')).toEqual(['Status red']);
    expect(matchPick(color, 'option 1 please')).toEqual(['Accent purple']);
    expect(matchPick(color, 'the first')).toEqual(['Accent purple']);
    expect(matchPick(color, 'the last one')).toEqual(['Status red']);
  });

  it('finds an option by its words', () => {
    expect(matchPick(color, 'let us go with neutral gray')).toEqual(['Neutral gray']);
    expect(matchPick(color, 'purple')).toEqual(['Accent purple']);
    expect(matchPick(color, 'Status red.')).toEqual(['Status red']);
  });

  it('gives null when nothing fits or two options fit a single pick', () => {
    expect(matchPick(color, 'something blue')).toBeNull();
    expect(matchPick(color, 'purple or red')).toBeNull();
    expect(matchPick(color, '')).toBeNull();
  });

  it('takes several options for a card that allows more than one', () => {
    expect(matchPick(checks, 'unit tests and the type check')).toEqual(['Unit tests', 'Type check']);
    expect(matchPick(checks, 'one and three')).toEqual(['Unit tests', 'Bundle size']);
    expect(matchPick(checks, 'all of them')).toEqual(['Unit tests', 'Type check', 'Bundle size']);
  });

  it('a word that two options share picks neither: the voice asks again', () => {
    const tests: VoiceQuestion = { question: 'Which tests?', multiSelect: true, options: [{ label: 'Unit tests' }, { label: 'Smoke tests' }, { label: 'Lint' }] };
    expect(matchPick(tests, 'tests')).toBeNull();
    expect(matchPick(tests, 'the unit tests')).toEqual(['Unit tests']);
    expect(matchPick(tests, 'unit and smoke tests')).toEqual(['Unit tests', 'Smoke tests']);
    const one: VoiceQuestion = { ...tests, multiSelect: false };
    expect(matchPick(one, 'tests')).toBeNull();
    expect(matchPick(one, 'smoke tests please')).toEqual(['Smoke tests']);
  });

  it('keeps the order of the card, not of the words', () => {
    expect(matchPick(checks, 'bundle size and unit tests')).toEqual(['Unit tests', 'Bundle size']);
  });
});

describe('answersFor: the answers map that the permission route takes', () => {
  it('keys each answer by the question text and joins several picks as the card does', () => {
    expect(answersFor([color, checks], [['Neutral gray'], ['Unit tests', 'Bundle size']])).toEqual({
      'Which color should the button use?': 'Neutral gray',
      'Which checks should run?': 'Unit tests, Bundle size',
    });
  });

  it('gives null when a question has no pick', () => {
    expect(answersFor([color, checks], [['Neutral gray']])).toBeNull();
    expect(answersFor([color], [[]])).toBeNull();
  });
});
