import { Component, computed, ElementRef, HostListener, inject, input, viewChild } from '@angular/core';
import { DomSanitizer } from '@angular/platform-browser';
import { decodeToken } from '../../../../shared/utils/token.utils';
import { RoomMemberContextService } from '../../../room-members/services/room-member-context.service';
import { MeetingStateService } from '../../services/meeting-state.service';

export interface PluginWindow {
	id: string;
	title: string;
	url: string;
}

export function getPluginIframeUrl(raw: string): string | null {
	try {
		const url = new URL(raw);
		return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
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
export class PluginIframeWindowComponent {
	private readonly sanitizer = inject(DomSanitizer);
	private readonly meeting = inject(MeetingStateService);
	private readonly member = inject(RoomMemberContextService);
	private readonly frame = viewChild<ElementRef<HTMLIFrameElement>>('pluginFrame');
	readonly plugin = input.required<PluginWindow>();
	private readonly url = computed(() => getPluginIframeUrl(this.plugin().url));
	readonly resourceUrl = computed(() => {
		const url = this.url();
		return url ? this.sanitizer.bypassSecurityTrustResourceUrl(url) : null;
	});

	@HostListener('window:message', ['$event'])
	async onMessage(event: MessageEvent): Promise<void> {
		const frame = this.frame()?.nativeElement.contentWindow;

		if (!frame || event.source !== frame || event.data?.type !== 'PluginGetLaunchParams') return;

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
