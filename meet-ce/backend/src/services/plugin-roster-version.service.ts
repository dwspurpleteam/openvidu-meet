import { injectable } from 'inversify';
import { model, Schema } from 'mongoose';

const schema = new Schema<{ _id: string; version: number }>(
	{ _id: String, version: { type: Number, required: true } },
	{ versionKey: false, bufferCommands: false }
);
export const PluginRosterVersionModel = model('PluginRosterVersion', schema);

@injectable()
export class PluginRosterVersionService {
	// Durable reservation BEFORE observation: a slow earlier request retains its smaller version.
	// Never expire/reset these small records while any consumer can retain a snapshot for the SID.
	async reserve(callId: string): Promise<number> {
		const update = (upsert: boolean) =>
			PluginRosterVersionModel.findOneAndUpdate(
				{ _id: callId, version: { $lt: Number.MAX_SAFE_INTEGER } },
				{ $inc: { version: 1 } },
				{ upsert, returnDocument: 'after', writeConcern: { w: 'majority' }, maxTimeMS: 3000 }
			).lean();
		// Simultaneous first observations can race on the unique _id upsert.
		const result = await update(true).catch((error: unknown) => {
			if (error && typeof error === 'object' && 'code' in error && error.code === 11000) return update(false);

			throw error;
		});

		if (!result || !Number.isSafeInteger(result.version) || result.version < 1)
			throw new Error('Roster version unavailable');

		return result.version;
	}
}
