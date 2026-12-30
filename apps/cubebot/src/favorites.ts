import { DurableObject } from 'cloudflare:workers';

// One object per Telegram user. Store the moves themselves so that sorting the
// catalog cannot silently switch a user's preferred solution.
export class Favorites extends DurableObject<Env> {
	getFavorite(caseId: string) {
		return this.ctx.storage.kv.get<string>(caseId);
	}

	getFavorites(caseIds: string[]) {
		return Object.fromEntries(caseIds.map((id) => [id, this.getFavorite(id)]));
	}

	changeFavorite(caseId: string, action: 'set' | 'clear', moves: string, updateId: number) {
		const { storage } = this.ctx;
		return storage.transactionSync(() => {
			// Telegram retains updates for 24h. IDs may restart after a week of inactivity.
			const key = 'update:' + caseId;
			const last = storage.kv.get<{ id: number; at: number }>(key);
			const now = Date.now();
			if (last && now - last.at <= 86_400_000 && updateId <= last.id) return { status: 'duplicate' } as const;

			// Keep the marker even after clearing, so an older set cannot restore the choice.
			storage.kv.put(key, { id: updateId, at: now });
			if (action === 'set') {
				storage.kv.put(caseId, moves);
				return { status: 'saved', favorite: moves } as const;
			}
			const favorite = this.getFavorite(caseId);
			if (favorite !== moves) return { status: 'stale', favorite } as const;
			storage.kv.delete(caseId);
			return { status: 'cleared', favorite: undefined } as const;
		});
	}
}
