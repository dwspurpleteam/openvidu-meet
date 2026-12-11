import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { effect } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { parseGetLaunchContextMessage, parseSecureLaunchContext } from '@dwspurpleteam/plugin-frontend-sdk';
import { HTTP_HEADERS } from '../../../../shared/constants/http-headers.constants';
import { HttpService } from '../../../../shared/services/http.service';
import { RuntimeConfigService } from '../../../../shared/services/runtime-config.service';
import { Component, computed, ElementRef, HostListener, inject, input, viewChild, OnDestroy } from '@angular/core';
import { DomSanitizer } from '@angular/platform-browser';
import { decodeToken } from '../../../../shared/utils/token.utils';
import { RoomMemberContextService } from '../../../room-members/services/room-member-context.service';
import { MeetingStateService } from '../../services/meeting-state.service';

export interface PluginWindow {
	id: string;
	activationId?: string;
	pluginId?: string;
	callId?: string;
	title: string;
	url: string;
}

export function getPluginIframeUrl(raw: string, activationId?: string): string | null {
	try {
		const url = new URL(raw);

		if (url.protocol !== 'https:' || url.username || url.password) return null;

		if (activationId) url.searchParams.set('activationId', activationId);

		return url.href;
	} catch {
		return null;
	}
}

@Component({
	selector: 'ov-plugin-iframe-window',
	// Plugins can prepare files, but the host iframe must explicitly permit the browser to save them.
	template: `
		@if (resourceUrl(); as url) {
			<iframe
				#pluginFrame
				(load)="onFrameLoad()"
				[src]="url"
				[title]="plugin().title"
				sandbox="allow-scripts allow-downloads"
				allow="camera 'none'; microphone 'none'; display-capture 'none'; geolocation 'none'"
				referrerpolicy="no-referrer"
			></iframe>
		}
	`,
	styles: `
		:host {
			display: block;
			height: 100%;
		}
		iframe {
			display: block;
			width: 100%;
			height: 100%;
			border: 0;
			background: white;
		}
	`
})
export class PluginIframeWindowComponent implements OnDestroy {
	private readonly sanitizer = inject(DomSanitizer);
	private readonly meeting = inject(MeetingStateService);
	private readonly member = inject(RoomMemberContextService);
	private readonly frame = viewChild<ElementRef<HTMLIFrameElement>>('pluginFrame');
	readonly plugin = input.required<PluginWindow>();
	private readonly url = computed(() => getPluginIframeUrl(this.plugin().url, this.plugin().activationId));
	readonly resourceUrl = computed(() => {
		const url = this.url();
		return url ? this.sanitizer.bypassSecurityTrustResourceUrl(url) : null;
	});

	private readonly http = inject(HttpClient);
	private readonly runtime = inject(RuntimeConfigService);
	private readonly ports = new Map<MessagePort, ReturnType<typeof setTimeout>>();
	private generation = 0;
	private disposed = false;
	private initialLoad = true;
	private documentProof?: { url: string; nonce: string };
	private preparingDocument?: Promise<void>;

	private async prepareDocument(): Promise<void> {
		if (this.preparingDocument) return this.preparingDocument;

		const url = this.url();
		const plugin = this.plugin();

		if (!url || !plugin.activationId || !plugin.pluginId || this.disposed) return;

		this.preparingDocument = (async () => {
			// Fetch the registered entry ourselves: WindowProxy/source alone survives navigation.
			const response = await fetch(url, {
				credentials: 'omit',
				cache: 'no-store',
				redirect: 'error',
				signal: AbortSignal.timeout(4500)
			});

			if (!response.ok || response.url !== url || !response.headers.get('content-type')?.includes('text/html'))
				throw new Error('Frontend unavailable');

			const html = await response.text();

			if (html.length > 1048576 || this.disposed || this.plugin() !== plugin || this.url() !== url) return;

			const bytes = crypto.getRandomValues(new Uint8Array(32));
			const nonce = btoa(String.fromCharCode(...bytes))
				.replace(/\+/g, '-')
				.replace(/\//g, '_')
				.replace(/=+$/, '');
			const document = new DOMParser().parseFromString(html, 'text/html');
			document.querySelectorAll('base,meta[name="plugin-document-nonce"]').forEach((element) => element.remove());
			const base = document.createElement('base');
			base.href = url;
			document.head.prepend(base);
			const proof = document.createElement('meta');
			proof.name = 'plugin-document-nonce';
			proof.content = nonce;
			document.head.append(proof);
			const iframe = this.frame()?.nativeElement;

			if (!iframe) return;

			this.resetSecureRequests();
			this.documentProof = { url, nonce };
			iframe.srcdoc = '<!doctype html>' + document.documentElement.outerHTML;
		})();

		try {
			await this.preparingDocument;
		} finally {
			this.preparingDocument = undefined;
		}
	}

	constructor() {
		effect(() => {
			this.plugin();

			if (this.documentProof && this.documentProof.url !== this.url()) {
				this.documentProof = undefined;
				this.frame()?.nativeElement.removeAttribute('srcdoc');
			}

			this.meeting.lkRoom();
			this.member.roomMemberToken();
			this.resetSecureRequests();
		});
	}

	onFrameLoad(): void {
		if (!this.initialLoad) this.resetSecureRequests();

		this.initialLoad = false;
	}

	resetSecureRequests(): void {
		this.generation++;

		for (const [port, timer] of this.ports) {
			clearTimeout(timer);
			port.close();
		}

		this.ports.clear();
	}

	ngOnDestroy(): void {
		this.disposed = true;
		this.resetSecureRequests();
	}

	private async secureLaunch(event: MessageEvent, frame: Window): Promise<void> {
		// The template has no allow-same-origin: this exact iframe must have opaque origin.
		// Origin:null alone never authenticates the caller; source is checked before entry.
		if (event.origin !== 'null' || event.ports?.length !== 1 || this.disposed || this.ports.size >= 32) return;

		const port = event.ports[0];
		let request;

		try {
			request = parseGetLaunchContextMessage(event.data);
		} catch {
			port.close();
			return;
		}

		const plugin = this.plugin();

		// Only the fetched document receives this proof. A redirected/navigated document cannot refresh.
		if (
			!this.documentProof ||
			this.documentProof.url !== this.url() ||
			request.documentNonce !== this.documentProof.nonce
		) {
			port.close();

			try {
				await this.prepareDocument();
			} catch {
				/* No grant on fetch/redirect/CORS failure. */
			}

			return;
		}

		const room = this.meeting.lkRoom();
		const token = this.member.roomMemberToken();
		const generation = this.generation;
		const timer = setTimeout(() => {
			this.ports.delete(port);
			port.close();
		}, 5000);
		this.ports.set(port, timer);
		const current = () =>
			!this.disposed &&
			this.ports.has(port) &&
			this.generation === generation &&
			this.plugin() === plugin &&
			this.meeting.lkRoom() === room &&
			this.member.roomMemberToken() === token &&
			this.frame()?.nativeElement.contentWindow === frame;
		const envelope = { schemaVersion: 2, requestId: request.requestId, nonce: request.nonce };

		try {
			if (
				!room ||
				!token ||
				!plugin.pluginId ||
				plugin.activationId !== request.activationId ||
				plugin.id !== 'plugin:' + request.activationId ||
				!plugin.callId
			)
				throw new Error();

			const callId = await room.getSid();

			if (!current() || callId !== plugin.callId) throw new Error();

			const data = parseSecureLaunchContext(
				await firstValueFrom(
					this.http.post<unknown>(
						this.runtime.resolveUrl(
							HttpService.INTERNAL_API_PATH_PREFIX +
								'/rooms/' +
								encodeURIComponent(room.name) +
								'/plugin-activations/' +
								encodeURIComponent(request.activationId) +
								'/launch-context'
						),
						{ schemaVersion: 2 },
						{ headers: { [HTTP_HEADERS.ROOM_MEMBER_TOKEN]: 'Bearer ' + token }, timeout: 4500 }
					)
				)
			);
			const latestCallId = await room.getSid();

			if (
				!current() ||
				latestCallId !== callId ||
				data.activationId !== request.activationId ||
				data.pluginId !== plugin.pluginId ||
				data.roomId !== room.name ||
				data.runtimeCallId !== callId ||
				data.session.id !== this.meeting.localParticipant()?.identity ||
				Date.parse(data.expiresAt) <= Date.now()
			)
				return;

			port.postMessage({ ...envelope, type: 'PluginGetLaunchContextResult', data });
		} catch (error) {
			if (current()) {
				const code =
					error instanceof HttpErrorResponse
						? error.status === 403
							? 'ACCESS_DENIED'
							: [401, 404].includes(error.status)
								? 'CONTEXT_NOT_READY'
								: 'HOST_UNAVAILABLE'
						: 'CONTEXT_NOT_READY';
				port.postMessage({ ...envelope, type: 'PluginGetLaunchContextError', error: { code } });
			}
		} finally {
			clearTimeout(timer);
			this.ports.delete(port);
			port.close();
		}
	}

	@HostListener('window:message', ['$event'])
	async onMessage(event: MessageEvent): Promise<void> {
		const frame = this.frame()?.nativeElement.contentWindow;

		if (!frame || event.source !== frame) return;

		if (event.data?.type === 'PluginGetLaunchContext') return this.secureLaunch(event, frame);

		if (event.data?.type !== 'PluginGetLaunchParams') return;

		const requestId: unknown = event.data.requestId;

		if (typeof requestId !== 'string' || !requestId || requestId.length > 256) return;

		const room = this.meeting.lkRoom();
		const participant = this.meeting.localParticipant();
		const token = this.member.roomMemberToken();
		const pluginId = this.plugin().id;

		try {
			if (!room || !participant || !token) throw new Error();

			const claims = decodeToken(token);
			const sessionId = room.localParticipant.identity;
			const roomName = JSON.parse(room.metadata ?? '{}')?.roomOptions?.roomName;
			const callId = await room.getSid();

			if (
				this.meeting.lkRoom() !== room ||
				this.frame()?.nativeElement.contentWindow !== frame ||
				this.plugin().id !== pluginId ||
				!sessionId ||
				claims.sub !== sessionId ||
				participant.identity !== sessionId ||
				this.meeting.localParticipant()?.identity !== sessionId ||
				claims.metadata.roomId !== room.name ||
				!callId ||
				typeof roomName !== 'string' ||
				!roomName ||
				!participant.name
			)
				throw new Error();

			const userId = claims.metadata.userId || claims.metadata.memberId || sessionId;
			frame.postMessage(
				{
					type: 'PluginGetLaunchParamsResult',
					requestId,
					data: {
						call: { id: callId, name: roomName },
						user: { id: userId, displayName: participant.name, isGuest: !claims.metadata.userId },
						session: { id: sessionId }
					}
				},
				'*'
			);
		} catch {
			if (this.frame()?.nativeElement.contentWindow === frame && this.plugin().id === pluginId) {
				frame.postMessage(
					{
						type: 'PluginGetLaunchParamsError',
						requestId,
						error: { code: 'LAUNCH_CONTEXT_NOT_READY', message: 'Контекст звонка недоступен' }
					},
					'*'
				);
			}
		}
	}
}
