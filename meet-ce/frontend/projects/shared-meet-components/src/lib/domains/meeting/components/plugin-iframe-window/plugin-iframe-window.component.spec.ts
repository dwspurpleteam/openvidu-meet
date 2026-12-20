import { HttpClient } from '@angular/common/http';
import { RuntimeConfigService } from '../../../../shared/services/runtime-config.service';
import { of, Subject } from 'rxjs';
import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { RoomMemberContextService } from '../../../room-members/services/room-member-context.service';
import { MeetingStateService } from '../../services/meeting-state.service';
import { PluginIframeWindowComponent, getPluginIframeUrl } from './plugin-iframe-window.component';

describe('PluginIframeWindowComponent', () => {
	it('binds quiz bootstrap activation without changing legacy URLs', () => {
		expect(getPluginIframeUrl('https://plugins.example/quiz?activationId=other&theme=dark#view', 'expected')).toBe('https://plugins.example/quiz?activationId=expected&theme=dark#view');
		expect(getPluginIframeUrl('https://plugins.example/notes?theme=dark')).toBe('https://plugins.example/notes?theme=dark');
		expect(getPluginIframeUrl('https://secret@plugins.example/quiz', 'expected')).toBeNull();
	});
	const room = signal<any>(undefined);
	const participant = signal<any>(undefined);
	const token = signal<string | undefined>(undefined);

	beforeEach(() => {
		room.set(undefined);
		participant.set(undefined);
		token.set(undefined);
		TestBed.configureTestingModule({
			providers: [
				{ provide: HttpClient, useValue: { post: jasmine.createSpy('post') } },
				{ provide: RuntimeConfigService, useValue: { resolveUrl: (path: string) => path } },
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

	it('bootstraps only fetched registered HTML; a navigated document cannot obtain a grant', async () => {
		const { fixture, frame } = setup();
		const activationId = '799f032c-0260-4b80-b9ad-7b05ab39a2cb';
		fixture.componentRef.setInput('plugin', {
			id:'plugin:'+ activationId,
			activationId,
			pluginId:'probe',
			callId:'RM_call',
			title:'Probe',
			url:'https://plugins.example/probe'
		});
		fixture.detectChanges();
		const url ='https://plugins.example/probe?activationId='+ activationId;
		const response = new Response('<html><head></head><body>Trusted</body></html>', {
			headers: {'content-type':'text/html'}
		});
		Object.defineProperty(response,'url', { value: url });
		const fetcher = spyOn(window,'fetch').and.resolveTo(response);
		const post = TestBed.inject(HttpClient).post as jasmine.Spy;
		const port = {
			postMessage: jasmine.createSpy('reply'),
			close: jasmine.createSpy('close')
		} as unknown as MessagePort;
		const request = {
			type:'PluginGetLaunchParams',
			schemaVersion: 2,
			activationId,
			requestId:'b'.repeat(43),
			nonce:'c'.repeat(43)
		};
		await fixture.componentInstance.onMessage({
			origin:'null',
			source: frame,
			ports: [port],
			data: request
		} as unknown as MessageEvent);
		expect(fetcher).toHaveBeenCalledWith(url, jasmine.objectContaining({ redirect:'error', credentials:'omit'}));
		expect(fixture.nativeElement.querySelector('iframe').srcdoc).toContain('plugin-document-nonce');
		expect(post).not.toHaveBeenCalled();
		expect(port.postMessage).not.toHaveBeenCalled();
		// Same WindowProxy after same-origin/path navigation is insufficient without document proof.
		fetcher.and.rejectWith(new TypeError('redirect blocked'));
		await fixture.componentInstance.onMessage({
			origin:'null',
			source: frame,
			ports: [port],
			data: request
		} as unknown as MessageEvent);
		expect(post).not.toHaveBeenCalled();
		expect(port.postMessage).not.toHaveBeenCalled();
	});

	it('refuses initial redirects or a mismatched fetched document before issuing any grant', async () => {
		const { fixture, frame } = setup();
		const activationId ='799f032c-0260-4b80-b9ad-7b05ab39a2cb';
		fixture.componentRef.setInput('plugin', {
			id:'plugin:'+ activationId,
			activationId,
			pluginId:'probe',
			callId:'RM_call',
			title:'Probe',
			url:'https://plugins.example/probe'});
		fixture.detectChanges();
		const response = new Response('<html>Foreign</html>', { headers: {'content-type':'text/html'} });
		Object.defineProperty(response,'url', { value:'https://plugins.example/other'});
		spyOn(window,'fetch').and.resolveTo(response);
		const port = {
			postMessage: jasmine.createSpy('reply'),
			close: jasmine.createSpy('close')
		} as unknown as MessagePort;
		await fixture.componentInstance.onMessage({
			origin:'null',
			source: frame,
			ports: [port],
			data: {
				type:'PluginGetLaunchParams',
				schemaVersion: 2,
				activationId,
				requestId:'b'.repeat(43),
				nonce:'c'.repeat(43)
			}
		} as unknown as MessageEvent);
		expect((TestBed.inject(HttpClient).post as jasmine.Spy)).not.toHaveBeenCalled();
		expect(port.postMessage).not.toHaveBeenCalled();
	});

	it('delivers grant only through the transferred port of the bound opaque iframe', async () => {
		room.set({ name: 'room', metadata: JSON.stringify({roomOptions:{roomName:'Call'}}), localParticipant: { identity: 'session' }, getSid: async () => 'RM_call' });
		participant.set({ identity: 'session', name: 'Alice' });
		token.set(tokenFor({ roomId: 'room', userId: 'alice' }));
		const { fixture, frame, send } = setup();
		const activationId = '799f032c-0260-4b80-b9ad-7b05ab39a2cb';
		fixture.componentRef.setInput('plugin', {
			id: 'plugin:' + activationId,
			activationId,
			pluginId: 'quiz',
			callId: 'RM_call',
			title: 'Quiz',
			url: 'https://plugins.example/quiz'
		});
		fixture.detectChanges();
		expect(fixture.nativeElement.querySelector('iframe').src).toBe('https://plugins.example/quiz?activationId=' + activationId
		);
		const post = TestBed.inject(HttpClient).post as jasmine.Spy;
		const data = {
			schemaVersion: 2,
			activationId,
			roomId: 'room',
			runtimeCallId: 'RM_call',
			subjectId: 'subject',
			pluginId:'quiz',
			session: { id:'session'},
			identity: { kind:'account', identified: true },
			platformRole:'speaker',
			platformPermissions: { meetingJoin: true },
			apiBaseUrl: 'https://plugins.example/quiz/api/v1',
			accessToken: 'a'.repeat(43),
			expiresAt: new Date(Date.now() + 120000).toISOString()
		};
		post.and.returnValue(of(data));
		const port = {
			postMessage: jasmine.createSpy('port'),
			close: jasmine.createSpy('close')
		} as unknown as MessagePort;
		Object.assign(fixture.componentInstance, {
			documentProof: { url: 'https://plugins.example/quiz?activationId=' + activationId, nonce: 'z'.repeat(43) }
		});
		const event = {
			origin: 'null',
			source: frame,
			ports: [port],
			data: {
				type: 'PluginGetLaunchParams',
				schemaVersion: 2,
				documentNonce: 'z'.repeat(43),
				activationId,
				requestId: 'b'.repeat(43),
				nonce: 'c'.repeat(43)
			}
		};
		await fixture.componentInstance.onMessage({ ...event, source: window } as unknown as MessageEvent);
		await fixture.componentInstance.onMessage({
			...event,
			origin: 'https://evil.example'
		} as unknown as MessageEvent);
		expect(post).not.toHaveBeenCalled();
		await fixture.componentInstance.onMessage(event as unknown as MessageEvent);
		expect(port.postMessage).toHaveBeenCalledWith(
			jasmine.objectContaining({ type: 'PluginGetLaunchParamsResult', data: { ...data, call: { id: 'RM_call', name: 'Call' }, user: { id: 'alice', displayName: 'Alice', isGuest: false } } })
		);
		expect(send).not.toHaveBeenCalled();
		expect(port.close).toHaveBeenCalled();
		const pending = new Subject<unknown>();
		post.and.returnValue(pending);
		const delayed = fixture.componentInstance.onMessage(event as unknown as MessageEvent);
		await Promise.resolve();
		fixture.componentInstance.ngOnDestroy();
		pending.next(data);
		pending.complete();
		await delayed;
		expect(port.postMessage).toHaveBeenCalledTimes(1);
	});

	function basicRequest(source: Window) {
		const send = jasmine.createSpy('reply');
		const event = {
			source, origin: 'null', ports: [{ postMessage: send, close: jasmine.createSpy('close') }],
			data: { type: 'PluginGetLaunchParams', schemaVersion: 2, requestId: 'b'.repeat(43), nonce: 'c'.repeat(43) }
		};
		return { event, send };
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
		const { fixture, frame } = setup();
		const { event, send } = basicRequest(frame);

		await fixture.componentInstance.onMessage({ ...event, source: window } as unknown as MessageEvent);
		expect(send).not.toHaveBeenCalled();
		await fixture.componentInstance.onMessage(event as unknown as MessageEvent);
		expect(send.calls.mostRecent().args as unknown[]).toEqual([
			{
				type: 'PluginGetLaunchParamsResult',
				schemaVersion: 2, requestId: 'b'.repeat(43), nonce: 'c'.repeat(43),
				data: {
					call: { id: 'RM_call', name: 'Call' },
					user: { id: 'alice', displayName: 'Alice', isGuest: false },
					session: { id: 'session' }
				}
			}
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
		const { fixture, frame } = setup();
		const { event, send } = basicRequest(frame);
		await fixture.componentInstance.onMessage(event as unknown as MessageEvent);
		expect(send.calls.mostRecent().args as unknown[]).toEqual([
			jasmine.objectContaining({
				data: jasmine.objectContaining({ user: { id: 'session', displayName: 'Guest', isGuest: true } })
			})
		]);
	});

	it('reports unavailable context instead of returning incomplete data', async () => {
		const { fixture, frame } = setup();
		const { event, send } = basicRequest(frame);
		await fixture.componentInstance.onMessage(event as unknown as MessageEvent);
		expect(send.calls.mostRecent().args as unknown[]).toEqual([
			jasmine.objectContaining({
				type: 'PluginGetLaunchParamsError',
				error: jasmine.objectContaining({ code: 'CONTEXT_NOT_READY' })
			})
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
		const { fixture, frame } = setup();
		const { event, send } = basicRequest(frame);
		const pending = fixture.componentInstance.onMessage(event as unknown as MessageEvent);
		room.set(undefined);
		resolveSid('RM_call');
		await pending;
		expect(send).not.toHaveBeenCalled();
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
