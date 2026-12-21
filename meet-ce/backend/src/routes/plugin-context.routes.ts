import type { Request, Response, NextFunction } from 'express';
import { Router } from 'express';
import { randomUUID } from 'crypto';
import { apiLimiter } from '../middlewares/rate-limit.middleware.js';
import { z } from 'zod';
import { container } from '../config/dependency-injector.config.js';
import { OpenViduMeetError } from '../models/error.model.js';
import { PluginContextService } from '../services/plugin-context.service.js';
import { PluginServiceAuthService, type PluginIntegration } from '../services/plugin-service-auth.service.js';

const launchParams = z.object({ roomId: z.string().min(1).max(256), activationId: z.uuid() }).strict();
const activationParams = z.object({ activationId: z.uuid() }).strict();
const verifyBody = z.object({ accessToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
const launchBody = z.object({ schemaVersion: z.literal(2) }).strict();
const noQuery = (req: Request) => Object.keys(req.query).length === 0;

const errorResponse = (res: Response, error: unknown) => {
	const status =
		error instanceof OpenViduMeetError && [401, 403, 404].includes(error.statusCode) ? error.statusCode : 503;
	const code =
		status === 401
			? 'INVALID_GRANT'
			: status === 403
				? 'ACCESS_DENIED'
				: status === 404
					? 'BINDING_NOT_FOUND'
					: 'AUTHORITY_UNAVAILABLE';
	return res.status(status).json({ code, requestId: randomUUID() });
};

const invalid = (res: Response) => res.status(422).json({ code: 'INVALID_REQUEST', requestId: randomUUID() });

const noStore = (_req: Request, res: Response, next: NextFunction) => {
	res.set('Cache-Control', 'no-store');
	next();
};

export const pluginLaunchRouter = Router();
pluginLaunchRouter.post(
	'/:roomId/plugin-activations/:activationId/launch-context',
	noStore,
	apiLimiter,
	async (req, res) => {
		const params = launchParams.safeParse(req.params);

		if (!params.success || !noQuery(req) || !launchBody.safeParse(req.body).success) return invalid(res);

		const header = req.headers['x-room-member-token'];

		if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
			return res.status(401).json({ code: 'AUTHENTICATION_REQUIRED', requestId: randomUUID() });
		}

		try {
			return res.json(
				await container
					.get(PluginContextService)
					.launch(params.data.roomId, params.data.activationId, header.slice(7))
			);
		} catch (error) {
			return errorResponse(res, error);
		}
	}
);

export const pluginServiceRouter = Router();
pluginServiceRouter.use(noStore, async (req, res, next) => {
	try {
		res.locals.pluginService = await container
			.get(PluginServiceAuthService)
			.validate(req.headers.authorization, req.socket.remoteAddress);
		next();
	} catch (error) {
		const status =
			error instanceof OpenViduMeetError && [401, 403].includes(error.statusCode) ? error.statusCode : 503;
		res.status(status).json({
			code:
				status === 503
					? 'AUTHORITY_UNAVAILABLE'
					: status === 403
						? 'ACCESS_DENIED'
						: 'INVALID_SERVICE_CREDENTIAL',
			requestId: randomUUID()
		});
	}
});

for (const [operation, scope] of [
	['grants/verify', 'grant.verify'],
	['roster', 'call.roster.read'],
	['lifecycle', 'call.lifecycle.read']
] as const) {
	const handler = async (req: Request, res: Response) => {
		const params = activationParams.safeParse(req.params);

		if (
			!params.success ||
			!noQuery(req) ||
			(operation === 'grants/verify' ? !verifyBody.safeParse(req.body).success : req.body !== undefined)
		)
			return invalid(res);

		const service = res.locals.pluginService as PluginIntegration;

		if (!service.scopes.includes(scope))
			return res.status(403).json({ code: 'SCOPE_DENIED', requestId: randomUUID() });

		try {
			const contexts = container.get(PluginContextService);
			const id = params.data.activationId;
			return res.json(
				operation === 'grants/verify'
					? await contexts.verify(verifyBody.parse(req.body).accessToken, id, service)
					: operation === 'roster'
						? await contexts.roster(id, service)
						: await contexts.lifecycle(id, service)
			);
		} catch (error) {
			return errorResponse(res, error);
		}
	};

	const path = '/activations/:activationId/' + operation;

	if (operation === 'grants/verify') pluginServiceRouter.post(path, handler);
	else pluginServiceRouter.get(path, handler);
}
