import { describe, it, expect } from 'vitest';
import { voiceMayCall, type PolicyTool } from './tool-policy.js';

const t = (name: string, hints: PolicyTool['hints'] = {}): PolicyTool => ({ name, hints });

describe('voiceMayCall: the read-only rule of voice tools', () => {
  it('a readOnly hint makes a tool a read', () => {
    expect(voiceMayCall(t('mcp__Mossad__find_meetings', { readOnly: true }))).toBe(true);
    expect(voiceMayCall(t('mcp__Atlassian__getJiraIssue', { readOnly: true }))).toBe(true);
  });

  it('a destructive hint makes a tool a write, whatever else it says', () => {
    expect(voiceMayCall(t('mcp__x__get_thing', { readOnly: true, destructive: true }))).toBe(false);
    expect(voiceMayCall(t('mcp__x__list_things', { destructive: true }))).toBe(false);
  });

  it('a readOnly hint that the name contradicts is a doubt, and a doubt is a write', () => {
    expect(voiceMayCall(t('mcp__x__delete_issue', { readOnly: true }))).toBe(false);
    expect(voiceMayCall(t('mcp__x__send_email', { readOnly: true }))).toBe(false);
    expect(voiceMayCall(t('mcp__Atlassian__executeWrite', { readOnly: true }))).toBe(false);
  });

  it('with no hint, the name decides: a read verb first and no write verb', () => {
    expect(voiceMayCall(t('mcp__google__gmail_search'))).toBe(true);
    expect(voiceMayCall(t('mcp__google__gmail_get_message'))).toBe(true);
    expect(voiceMayCall(t('mcp__google__calendar_list_events'))).toBe(true);
    expect(voiceMayCall(t('mcp__google__gmail_create_draft'))).toBe(false);
    expect(voiceMayCall(t('mcp__google__docs_batch_update'))).toBe(false);
    expect(voiceMayCall(t('mcp__Atlassian__transitionJiraIssue'))).toBe(false);
    expect(voiceMayCall(t('mcp__Atlassian__addOrEditJiraIssueComment'))).toBe(false);
    expect(voiceMayCall(t('mcp__united__united_book'))).toBe(false);
    // No verb at all: not sure, so a write.
    expect(voiceMayCall(t('mcp__Mossad__commitments'))).toBe(false);
  });

  it('refuses Doppler, the Inbox server and the Dispatch thread server whatever the hint', () => {
    expect(voiceMayCall(t('mcp__doppler__doppler_list_secrets', { readOnly: true }))).toBe(false);
    expect(voiceMayCall(t('mcp__plugin-previews__preview', { readOnly: true }))).toBe(false);
    expect(voiceMayCall(t('mcp__dispatch__list_threads', { readOnly: true }))).toBe(false);
  });

  it('allows only the read tools of the memory server', () => {
    expect(voiceMayCall(t('mcp__memory__zoom'))).toBe(true);
    expect(voiceMayCall(t('mcp__memory__spawn_thread', { readOnly: true }))).toBe(false);
  });

  it('refuses a built-in tool and a malformed name', () => {
    expect(voiceMayCall(t('Bash', { readOnly: true }))).toBe(false);
    expect(voiceMayCall(t('mcp____x', { readOnly: true }))).toBe(false);
    expect(voiceMayCall(t('', {}))).toBe(false);
  });
});
