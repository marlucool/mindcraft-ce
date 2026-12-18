export class MemoryBank {
	constructor() {
		this.memory = {};
		this.enabled = true;
		this.routePlaces = new Map();
		this.experiences = [];
	}

	rememberPlace(name, x, y, z) {
		this.memory[name] = [x, y, z];
	}

	recallPlace(name) {
		return this.memory[name];
	}

	lookup(name) {
		return this.routePlaces.get(name) ?? null;
	}

	rememberHere(name, x, y, z) {
		if (typeof name !== 'string' || !name.trim()
			|| ![x, y, z].every(Number.isFinite)) return null;
		const previous = this.routePlaces.get(name);
		const place = {
			name,
			x,
			y,
			z,
			lastVisitTs: Date.now(),
			visitCount: (previous?.visitCount ?? 0) + 1,
			visited: true
		};
		this.routePlaces.set(name, place);
		return place;
	}

	placesNear(x, z, radius) {
		if (![x, z, radius].every(Number.isFinite) || radius < 0) return [];
		return [...this.routePlaces.values()]
			.filter(place => Math.hypot(place.x - x, place.z - z) <= radius)
			.map(place => ({ ...place }));
	}

	logExperience(text) {
		if (typeof text !== 'string' || !text.trim()) return;
		this.experiences.push(text.trim());
		if (this.experiences.length > 100) this.experiences.splice(0, this.experiences.length - 100);
	}

	getRouteData() {
		return {
			places: [...this.routePlaces.values()].map(place => ({ ...place })),
			experiences: this.experiences.slice(-100)
		};
	}

	loadRouteData(data) {
		this.routePlaces.clear();
		this.experiences = [];
		if (!data || typeof data !== 'object' || Array.isArray(data)) return;
		if (Array.isArray(data.places)) {
			for (const place of data.places) {
				if (!place || typeof place.name !== 'string' || !place.name.trim()
					|| ![place.x, place.y, place.z].every(Number.isFinite)) continue;
				this.routePlaces.set(place.name, {
					name: place.name,
					x: place.x,
					y: place.y,
					z: place.z,
					lastVisitTs: Number.isFinite(place.lastVisitTs) ? place.lastVisitTs : 0,
					visitCount: Number.isInteger(place.visitCount) && place.visitCount > 0 ? place.visitCount : 1,
					visited: true
				});
			}
		}
		if (Array.isArray(data.experiences)) {
			this.experiences = data.experiences
				.filter(entry => typeof entry === 'string' && entry.trim())
				.slice(-100)
				.map(entry => entry.trim());
		}
	}

	getJson() {
		return this.memory;
	}

	loadJson(json) {
		this.memory = json && typeof json === 'object' && !Array.isArray(json) ? json : {};
	}

	getKeys() {
		return Object.keys(this.memory).join(', ');
	}
}
