<script lang="ts">
	import { tick } from 'svelte';
	import Button from '$components/Button.svelte';
	import * as m from '$lib/paraglide/messages';
	import { ng } from '$lib/ng/i18n';

	const arrows: Record<string, [number, number]> = {
		ArrowLeft: [-1, 0],
		ArrowRight: [1, 0],
		ArrowUp: [0, -1],
		ArrowDown: [0, 1]
	};
	const clamp = (value: number) => Math.max(0, Math.min(1, value));
	let { src, onsample }: { src: string; onsample: (color: string) => void } = $props();
	let photo = $state<HTMLImageElement>();
	let opener: HTMLButtonElement;
	let target = $state<HTMLButtonElement>();
	let open = $state(false);
	let broken = $state(false);
	let selection = $state<{ x: number; y: number; color: string } | null>(null);
	let error = $state(false);

	function sample(x: number, y: number) {
		if (!photo?.naturalWidth || !photo.naturalHeight) return;
		const canvas = document.createElement('canvas');
		canvas.width = canvas.height = 1;
		try {
			const context = canvas.getContext('2d');
			if (!context) throw new Error('Canvas unavailable');
			const pixelX = Math.min(photo.naturalWidth - 1, Math.floor(x * photo.naturalWidth));
			const pixelY = Math.min(photo.naturalHeight - 1, Math.floor(y * photo.naturalHeight));
			context.drawImage(photo, pixelX, pixelY, 1, 1, 0, 0, 1, 1);
			const [r, g, b, alpha] = context.getImageData(0, 0, 1, 1).data;
			if (!alpha) throw new Error('Transparent pixel');
			const color =
				'#' +
				[r, g, b]
					.map((channel) => channel.toString(16).padStart(2, '0'))
					.join('')
					.toUpperCase();
			selection = { x, y, color };
			error = false;
		} catch {
			selection = null;
			error = true;
		}
	}

	function close() {
		open = false;
		selection = null;
		error = false;
		opener?.focus();
	}

	async function toggle() {
		if (open) {
			close();
			return;
		}
		open = true;
		await tick();
		target?.focus();
	}

	function select(event: MouseEvent & { currentTarget: HTMLButtonElement }) {
		if (event.detail === 0) {
			sample(selection?.x ?? 0.5, selection?.y ?? 0.5);
			return;
		}
		// The overlay fits the displayed image exactly, rather than spanning any letterboxing.
		const rect = event.currentTarget.getBoundingClientRect();
		sample(clamp((event.clientX - rect.left) / rect.width), clamp((event.clientY - rect.top) / rect.height));
	}

	function keydown(event: KeyboardEvent) {
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			close();
			return;
		}
		const direction = arrows[event.key];
		if (!direction) return;
		event.preventDefault();
		const step = event.shiftKey ? 0.01 : 0.05;
		sample(
			clamp((selection?.x ?? 0.5) + direction[0] * step),
			clamp((selection?.y ?? 0.5) + direction[1] * step)
		);
	}
</script>

<div class="sampler">
	<div class="frame">
		<img
			bind:this={photo}
			{src}
			alt={ng.filament_fields_image()}
			onerror={() => {
				broken = true;
				selection = null;
			}}
		/>
		{#if open && !broken}
			<button
				bind:this={target}
				type="button"
				class="target"
				aria-label={ng.filament_image_sample_target()}
				onclick={select}
				onkeydown={keydown}
			>
				{#if selection}
					<span
						class="marker"
						style:left={selection.x * 100 + '%'}
						style:top={selection.y * 100 + '%'}
						aria-hidden="true"
					></span>
				{/if}
			</button>
		{/if}
	</div>
	<button type="button" class="btn sample-toggle" bind:this={opener} aria-expanded={open} onclick={toggle}>
		{ng.filament_image_sample()}
	</button>
	{#if open}
		<div class="instructions">{ng.filament_image_sample_instructions()}</div>
		{#if broken || error}<span role="alert">{ng.filament_image_sample_error()}</span>{/if}
		<output aria-live="polite">
			{#if selection}
				<span class="swatch" style:background-color={selection.color} aria-hidden="true"></span>
				{selection.color}
			{/if}
		</output>
		<div class="actions">
			<Button variant="outline" onclick={close}>{m['buttons.cancel']()}</Button>
			<Button
				disabled={!selection}
				onclick={() => {
					if (selection) {
						onsample(selection.color);
						close();
					}
				}}
			>
				{ng.filament_image_sample_apply()}
			</Button>
		</div>
	{/if}
</div>

<style>
	.sampler {
		display: grid;
		justify-items: start;
		gap: 8px;
		max-width: 100%;
	}
	.frame {
		position: relative;
		width: fit-content;
		max-width: 100%;
	}
	img {
		display: block;
		max-width: 100%;
		max-height: 240px;
		width: auto;
		height: auto;
		border-radius: var(--radius-md);
	}
	.target {
		position: absolute;
		inset: 0;
		padding: 0;
		border: 0;
		border-radius: var(--radius-md);
		background: transparent;
		cursor: crosshair;
	}
	.target:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	.sample-toggle {
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: var(--radius);
		color: var(--text);
		padding: 5px 9px;
		font: inherit;
		cursor: pointer;
	}
	.marker {
		position: absolute;
		width: 14px;
		height: 14px;
		border: 2px solid white;
		border-radius: 50%;
		box-shadow: 0 0 0 1px black;
		transform: translate(-50%, -50%);
		pointer-events: none;
	}
	.instructions {
		color: var(--text-dim);
	}
	output,
	.actions {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 8px;
	}
	.swatch {
		width: 20px;
		height: 20px;
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
	}
</style>
