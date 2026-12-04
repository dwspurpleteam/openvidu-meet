import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { RoomMemberContextService } from '../../../room-members/services/room-member-context.service';
import { MeetingStateService } from '../../services/meeting-state.service';
import { PluginIframeWindowComponent } from './plugin-iframe-window.component';

describe('PluginIframeWindowComponent', () => {
	const room = signal<any>(undefined);
	const participant = signal<any>(undefined);
	const token = signal<string | undefined>(undefined);

	beforeEach(() => {
		room.set(undefined);
		participant.set(undefined);
		token.set(undefined);
		TestBed.configureTestingModule({
			providers: [
				{ provide: MeetingStateService, useValue: { lkRoom: room, localParticipant: participant } },
				{ provide: RoomMemberContextService, useValue: { roomMemberToken: token } }
			]
		});
	});

	function setup() {
		const fixture = TestBed.createComponent(PluginIframeWindowComponent);
		fixture.componentRef.setInput('plugin', {
			id: 'plugin:one',
			title: 'Notes',
			url: 'https://plugins.example.invalid/notes'
		});
		fixture.detectChanges();
		const element: HTMLIFrameElement = fixture.nativeElement.querySelector('iframe');
		const send = jasmine.createSpy('postMessage');
		const frame = { postMessage: send } as unknown as Window;
		spyOnProperty(element, 'contentWindow', 'get').and.returnValue(frame);
		return { fixture, frame, send };
	}

	function tokenFor(metadata: object): string {
		return `${btoa('{}')}.${btoa(JSON.stringify({ sub: 'session', metadata: JSON.stringify(metadata) }))}.signature`;
	}

	it('returns the call sid and current user only to the plugin window', async () => {
		room.set({
			name: 'room',
			metadata: JSON.stringify({ roomOptions: { roomName: 'Call' } }),
			localParticipant: { identity: 'session' },
			getSid: async () => 'RM_call'
		});
		participant.set({ identity: 'session', name: 'Alice' });
		token.set(tokenFor({ roomId: 'room', userId: 'alice' }));
		const { fixture, frame, send } = setup();
		const data = { type: 'PluginGetLaunchParams', requestId: 'request' };
		await fixture.componentInstance.onMessage({ source: window, data } as unknown as MessageEvent);
		expect(send).not.toHaveBeenCalled();
		await fixture.componentInstance.onMessage({ source: frame, data } as unknown as MessageEvent);
		expect(send.calls.mostRecent().args as unknown[]).toEqual([
			{
				type: 'PluginGetLaunchParamsResult',
				requestId: 'request',
				data: {
					call: { id: 'RM_call', name: 'Call' },
					user: { id: 'alice', displayName: 'Alice', isGuest: false },
					session: { id: 'session' }
				}
			},
			'*'
		]);
	});

	it('uses the session identity for an anonymous guest', async () => {
		room.set({
			name: 'room',
			metadata: JSON.stringify({ roomOptions: { roomName: 'Call' } }),
			localParticipant: { identity: 'session' },
			getSid: async () => 'RM_call'
		});
		participant.set({ identity: 'session', name: 'Guest' });
		token.set(tokenFor({ roomId: 'room' }));
		const { fixture, frame, send } = setup();
		await fixture.componentInstance.onMessage({
			source: frame,
			data: { type: 'PluginGetLaunchParams', requestId: 'request' }
		} as unknown as MessageEvent);
		expect(send.calls.mostRecent().args as unknown[]).toEqual([
			jasmine.objectContaining({
				data: jasmine.objectContaining({ user: { id: 'session', displayName: 'Guest', isGuest: true } })
			}),
			'*'
		]);
	});

	it('reports unavailable context instead of returning incomplete data', async () => {
		const { fixture, frame, send } = setup();
		await fixture.componentInstance.onMessage({
			source: frame,
			data: { type: 'PluginGetLaunchParams', requestId: 'request' }
		} as unknown as MessageEvent);
		expect(send.calls.mostRecent().args as unknown[]).toEqual([
			jasmine.objectContaining({
				type: 'PluginGetLaunchParamsError',
				error: jasmine.objectContaining({ code: 'LAUNCH_CONTEXT_NOT_READY' })
			}),
			'*'
		]);
	});

	it('does not send the old call context after the meeting changes', async () => {
		let resolveSid!: (sid: string) => void;
		room.set({
			name: 'room',
			metadata: JSON.stringify({ roomOptions: { roomName: 'Call' } }),
			localParticipant: { identity: 'session' },
			getSid: () =>
				new Promise<string>((resolve) => {
					resolveSid = resolve;
				})
		});
		participant.set({ identity: 'session', name: 'Alice' });
		token.set(tokenFor({ roomId: 'room', userId: 'alice' }));
		const { fixture, frame, send } = setup();
		const pending = fixture.componentInstance.onMessage({
			source: frame,
			data: { type: 'PluginGetLaunchParams', requestId: 'request' }
		} as unknown as MessageEvent);
		room.set(undefined);
		resolveSid('RM_call');
		await pending;
		expect(send.calls.mostRecent().args as unknown[]).toEqual([
			jasmine.objectContaining({
				type: 'PluginGetLaunchParamsError'
			}),
			'*'
		]);
	});
	it('allows report downloads while preserving iframe isolation', () => {
		const fixture = TestBed.createComponent(PluginIframeWindowComponent);
		fixture.componentRef.setInput('plugin', {
			id: 'plugin:attendance',
			title: 'Attendance',
			url: 'https://plugins.example.invalid/attendance'
		});
		fixture.detectChanges();
		const frame: HTMLIFrameElement = fixture.nativeElement.querySelector('iframe');
		expect(Array.from(frame.sandbox).sort()).toEqual(['allow-downloads', 'allow-scripts']);
	});

	it('does not reset src when a snapshot replaces the descriptor with the same URL', () => {
		const fixture = TestBed.createComponent(PluginIframeWindowComponent);
		const plugin = { id: 'plugin:one', title: 'Notes', url: 'https://plugins.example.invalid/notes' };
		fixture.componentRef.setInput('plugin', plugin);
		fixture.detectChanges();
		const frame: HTMLIFrameElement = fixture.nativeElement.querySelector('iframe');
		const src = spyOnProperty(frame, 'src', 'set').and.callThrough();
		fixture.componentRef.setInput('plugin', { ...plugin });
		fixture.detectChanges();
		expect(src).not.toHaveBeenCalled();
		expect(fixture.nativeElement.querySelector('iframe')).toBe(frame);
	});

	it('rejects URLs without HTTPS or with credentials', () => {
		const fixture = TestBed.createComponent(PluginIframeWindowComponent);

		for (const url of [
			'http://plugins.example.invalid/notes',
			'javascript:alert(1)',
			'https://user:secret@plugins.example.invalid'
		]) {
			fixture.componentRef.setInput('plugin', { id: 'plugin:one', title: 'Notes', url });
			fixture.detectChanges();
			expect(fixture.nativeElement.querySelector('iframe')).toBeNull();
		}
	});

	it('renders an HTTPS plugin iframe with scripts and an opaque origin', () => {
		const fixture = TestBed.createComponent(PluginIframeWindowComponent);
		const url = 'https://calls.example.invalid/apps/plugin-attendance/?callId=RM_one';
		fixture.componentRef.setInput('plugin', { id: 'plugin:one', title: 'Attendance', url });
		fixture.detectChanges();
		const frame: HTMLIFrameElement = fixture.nativeElement.querySelector('iframe');
		expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-downloads');
		expect(frame.referrerPolicy).toBe('no-referrer');
		expect(frame.src).toBe(url);
	});
});
