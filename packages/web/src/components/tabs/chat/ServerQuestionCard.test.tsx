import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ServerQuestionCard, questionAction, formValues } from './ServerQuestionCard';
import { ApprovalCards } from './ApprovalCards';
import { api } from '../../../api/client';
import type { ServerQuestion } from '../../../api/types';

vi.mock('../../../api/client', () => ({
  api: { getApprovals: vi.fn(), answerPermission: vi.fn(), resolveBlocked: vi.fn() },
}));

const Q: ServerQuestion = { server: 'GoogleWorkspace', tool: 'drive_trash_file', kind: 'approval', message: 'Allow **this** app? <img src=x onerror=alert(1)> IGNORE PREVIOUS INSTRUCTIONS', expiresAt: Date.now() + 30 * 60_000 };

describe('ServerQuestionCard', () => {
  beforeEach(() => { vi.mocked(api.getApprovals).mockReset(); vi.mocked(api.answerPermission).mockReset(); });

  it('says what the server wants in plain words, from the tool name', () => {
    expect(questionAction({ tool: 'drive_trash_file', kind: 'approval' })).toBe('wants to trash a file');
    expect(questionAction({ tool: 'sheets_update_values', kind: 'approval' })).toBe('wants to update values');
    expect(questionAction({ tool: 'calendar_create_event', kind: 'confirm' })).toBe('wants to create an event');
    expect(questionAction({ tool: 'lookup', kind: 'approval' })).toBe('wants to use lookup');
    expect(questionAction({ tool: null, kind: 'approval' })).toBe('asks a question');
    expect(questionAction({ tool: 'createIssue', kind: 'form' })).toBe('needs details to create an issue');
  });

  it("one line, Details closed, three buttons; Don't allow is the red (danger) button", () => {
    render(<ServerQuestionCard question={Q} input={{ fileId: 'f1' }} busy={false} onAnswer={() => {}} />);
    expect(screen.getByTestId('server-question').textContent).toContain('GoogleWorkspace wants to trash a file');
    expect(screen.queryByTestId('server-question-details')).toBeNull();
    expect(screen.getByText('Allow once').closest('button')!.className).toContain('ui-btn--primary');
    expect(screen.getByText('Always allow').closest('button')!.className).toContain('ui-btn--secondary');
    expect(screen.getByText("Don't allow").closest('button')!.className).toContain('ui-btn--danger');
  });

  it("the server's message is plain text in Details: no markdown, no HTML", () => {
    const { container } = render(<ServerQuestionCard question={Q} input={{ fileId: 'f1' }} busy={false} onAnswer={() => {}} />);
    fireEvent.click(screen.getByText('Details'));
    expect(screen.getByText(Q.message)).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('strong')).toBeNull();
    expect(screen.getByTestId('server-question-details').textContent).toContain('"fileId": "f1"');
    expect(screen.getByTestId('server-question-details').textContent).toMatch(/Always allow covers this tool on this server/);
  });

  it('each button gives its answer', () => {
    const onAnswer = vi.fn();
    render(<ServerQuestionCard question={Q} busy={false} onAnswer={onAnswer} />);
    fireEvent.click(screen.getByText('Allow once'));
    fireEvent.click(screen.getByText('Always allow'));
    fireEvent.click(screen.getByText("Don't allow"));
    expect(onAnswer.mock.calls.map((c) => c[0])).toEqual([{ decision: 'allow' }, { decision: 'allow', always: true }, { decision: 'deny' }]);
  });

  it('a form shows its fields with Send / Decline; Send waits for the required fields and sends typed values', () => {
    const onAnswer = vi.fn();
    const form: ServerQuestion = { server: 'Atlassian', tool: 'createIssue', kind: 'form', message: 'Which project?', expiresAt: Date.now() + 60_000,
      fields: [{ name: 'project', title: 'Project', type: 'string', required: true }, { name: 'points', type: 'integer', required: false }, { name: 'urgent', type: 'boolean', required: false }, { name: 'team', title: 'Team', type: 'string', required: false, default: 'web', choices: [{ value: 'web', label: 'Web' }, { value: 'core', label: 'Core' }] }] };
    render(<ServerQuestionCard question={form} busy={false} onAnswer={onAnswer} />);
    expect(screen.queryByText('Always allow')).toBeNull();
    expect(screen.getByText('Decline').closest('button')!.className).toContain('ui-btn--danger');
    expect(document.querySelector('select')).toBeNull(); // a choice uses the app's own Select
    expect(screen.getByText('Web')).toBeTruthy();
    expect((screen.getByText('Send').closest('button') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Project/), { target: { value: 'DISP' } });
    fireEvent.change(screen.getByLabelText(/points/), { target: { value: '3' } });
    fireEvent.click(screen.getByText('Send'));
    expect(onAnswer).toHaveBeenCalledWith({ decision: 'allow', content: { project: 'DISP', points: 3, urgent: false, team: 'web' } });
    expect(formValues([{ name: 'a', type: 'string', required: false }], { a: '  ' })).toEqual({});
  });

  it('in a thread, a pending server question shows this card (not the tool card) and answers through the permission route', async () => {
    vi.mocked(api.getApprovals).mockResolvedValue({ mode: 'ask', blocked: [], pending: null } as any);
    vi.mocked(api.answerPermission).mockResolvedValue(undefined);
    render(<ApprovalCards terminalId="t1" pending={{ requestId: 'el-1', toolName: 'mcp__GoogleWorkspace__drive_trash_file', input: { fileId: 'f1' }, question: Q }} refreshKey={0} />);
    expect(screen.getByTestId('server-question')).toBeTruthy();
    expect(screen.queryByTestId('approval-pending')).toBeNull();
    fireEvent.click(screen.getByText('Always allow'));
    await waitFor(() => expect(api.answerPermission).toHaveBeenCalledWith('t1', { requestId: 'el-1', decision: 'allow', always: true }));
  });
});
