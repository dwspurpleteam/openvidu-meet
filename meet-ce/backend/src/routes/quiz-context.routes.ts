import type { Request, Response, NextFunction } from 'express';
import { Router } from 'express';
import { apiLimiter } from '../middlewares/rate-limit.middleware.js';
import { z } from 'zod';
import { container } from '../config/dependency-injector.config.js';
import { OpenViduMeetError, rejectRequestFromMeetError } from '../models/error.model.js';
import { QuizContextService, quizUnavailable } from '../services/quiz-context.service.js';
import { QuizServiceAuthService } from '../services/quiz-service-auth.service.js';

const id = z
	.string()
	.min(1)
	.max(256)
	.refine(
		(value) => !value.includes('/') && !value.includes('\\') && [...value].every((char) => char.charCodeAt(0) >= 32)
	);
const binding = z.object({ roomId: id, callId: id });
const verifyBody = z.object({ accessToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/), activationId: z.uuid() }).strict();
const launchParams = z.object({ roomId: id, activationId: z.uuid() });

const errorResponse = (res: Response, error: unknown) => {
	// Never log/echo credentials, request bodies, dependency exception messages or validation input.
	const safe =
		error instanceof OpenViduMeetError && [401, 403, 404].includes(error.statusCode)
			? new OpenViduMeetError(
					error.name,
					error.statusCode === 404 ? 'Quiz binding not found' : 'Quiz access denied',
					error.statusCode
				)
			: quizUnavailable();
	return rejectRequestFromMeetError(res, safe);
};

const invalidRequest = (res: Response) =>
	res.status(422).json({ error: 'Unprocessable Entity', message: 'Invalid Quiz request' });
const noQuery = (req: Request) => Object.keys(req.query).length === 0;

const noStore = (_req: Request, res: Response, next: NextFunction) => {
	res.set('Cache-Control', 'no-store');
	next();
};

export const quizLaunchRouter = Router();
quizLaunchRouter.post(
	'/:roomId/plugin-activations/:activationId/launch-context',
	noStore,
	apiLimiter,
	async (req, res) => {
		const params = launchParams.safeParse(req.params);

		if (
			!params.success ||
			!noQuery(req) ||
			(req.body !== undefined && !z.object({}).strict().safeParse(req.body).success)
		)
			return invalidRequest(res);

		// Header only: the existing media query-token fallback must not expose credentials in URLs here.
		const header = req.headers['x-room-member-token'];

		if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
			return errorResponse(res, new OpenViduMeetError('Unauthorized', 'Room member token required', 401));
		}

		try {
			return res.json(
				await container
					.get(QuizContextService)
					.launch(params.data.roomId, params.data.activationId, header.slice(7))
			);
		} catch (error) {
			return errorResponse(res, error);
		}
	}
);

export const quizServiceRouter = Router();
quizServiceRouter.use(noStore, (req, res, next) => {
	try {
		container.get(QuizServiceAuthService).validate(req.headers['x-quiz-service-key'], req.socket.remoteAddress);
		next();
	} catch (error) {
		errorResponse(res, error);
	}
});
quizServiceRouter.post('/context/verify', async (req, res) => {
	const body = verifyBody.safeParse(req.body);

	if (!body.success || !noQuery(req)) return invalidRequest(res);

	try {
		return res.json(await container.get(QuizContextService).verify(body.data.accessToken, body.data.activationId));
	} catch (error) {
		return errorResponse(res, error);
	}
});
quizServiceRouter.get('/rooms/:roomId/calls/:callId/roster', async (req, res) => {
	const params = binding.safeParse(req.params);

	if (!params.success || !noQuery(req)) return invalidRequest(res);

	try {
		return res.json(await container.get(QuizContextService).roster(params.data.roomId, params.data.callId));
	} catch (error) {
		return errorResponse(res, error);
	}
});
quizServiceRouter.get('/calls/:callId/lifecycle', async (req, res) => {
	const callId = id.safeParse(req.params.callId);
	const query = z.object({ roomId: id.optional() }).strict().safeParse(req.query);

	if (!callId.success || !query.success) return invalidRequest(res);

	try {
		return res.json(await container.get(QuizContextService).lifecycle(callId.data, query.data.roomId));
	} catch (error) {
		return errorResponse(res, error);
	}
});
