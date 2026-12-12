import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	addStep,
	createSession,
	deleteSession,
	listSessions,
	toWireFilamentId,
	updateStep
} from './calibrationApi';

vi.mock('$lib/api/config', () => ({ API_BASE: 'http://spoolman.test/api/v1' }));
afterEach(() => vi.unstubAllGlobals());

describe('calibration identifiers', () => {
	it('keeps normal ids numeric and rejects malformed route values', () => {
		expect(toWireFilamentId(' 42 ')).toBe(42);
		for (const invalid of ['not-an-id', '', '1.2', '1e2', '001', '1&status=archived']) {
			expect(() => toWireFilamentId(invalid)).toThrow();
		}
	});

	it('retains the exact filament, session and step across create, resume, update and delete', async () => {
		const filamentId = '1235491467233722369';
		const sessionId = '1235492867514826753';
		const stepId = '1235492868280713217';
		const step = `{"id":${stepId},"session_id":${sessionId},"step_type":"temperature"}`;
		const session = `{"id":${sessionId},"filament_id":${filamentId},"steps":[${step}]}`;
		const responses = [session, step, `[${session}]`, step, '{}'];
		const calls: [string, string, unknown][] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string, init: RequestInit) => {
				calls.push([
					init.method ?? 'GET',
					url.split('/api/v1/calibration')[1],
					init.body ? JSON.parse(String(init.body)) : null
				]);
				return new Response(responses.shift());
			})
		);
		const created = await createSession(filamentId);
		expect(created.filamentId).toBe(filamentId);
		const saved = await addStep(created.id, { step_type: 'temperature' });
		expect(saved.sessionId).toBe(sessionId);
		const [resumed] = await listSessions(filamentId);
		await updateStep(resumed.steps[0].id, { notes: 'updated' });
		await deleteSession(resumed.id);
		expect(calls).toEqual([
			['POST', '/session', { filament_id: filamentId }],
			['POST', '/session/' + sessionId + '/step', { step_type: 'temperature' }],
			['GET', '/session?filament_id=' + filamentId, null],
			['PATCH', '/step/' + stepId, { notes: 'updated' }],
			['DELETE', '/session/' + sessionId, null]
		]);
	});
});
