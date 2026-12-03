import type { GearRequest, GearResponse } from '../adventure_planner/gearHandler';

export default async function handler(request: GearRequest, response: GearResponse) {
	const { handleGearMcp } = await import('../adventure_planner/gearHandler.js');
	return handleGearMcp(request, response);
}
