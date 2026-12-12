<script lang="ts">
	import * as m from '$lib/paraglide/messages';
	import { ng } from '$lib/ng/i18n';
	import type { SpoolUsageEvent } from '$lib/ng/usageEventsApi';
	import { formatDateTime } from '$lib/utils/datetime';

	let { events, failed }: { events: SpoolUsageEvent[] | undefined; failed: boolean } = $props();
	const pageSize = 20;
	let expanded = $state(false);
	let page = $state(0);
	let last = $derived(Math.max(0, Math.ceil((events?.length ?? 0) / pageSize) - 1));
	let current = $derived(Math.min(page, last));
</script>

<details bind:open={expanded}>
	<summary
		>{ng.spool_usage_history_title()}{#if events}
			({events.length}){/if}</summary
	>
	{#if expanded}
		{#if failed}
			<p role="alert">{ng.home_load_error_desc()}</p>
		{:else if !events}
			<p role="status">{ng.loading()}</p>
		{:else if !events.length}
			<p>{ng.spool_usage_history_empty()}</p>
		{:else}
			{#if last}
				<div class="pager">
					<button disabled={!current} onclick={() => (page = current - 1)}>{m['pagination.prev']()}</button>
					<span aria-live="polite">{current + 1} / {last + 1}</span>
					<button disabled={current === last} onclick={() => (page = current + 1)}
						>{m['pagination.next']()}</button
					>
				</div>
			{/if}
			<ol aria-label={ng.spool_usage_history_title()}>
				{#each events.slice(current * pageSize, (current + 1) * pageSize) as event (event.id)}
					<li>
						<time datetime={event.time}
							><span class="sr">{ng.spool_usage_history_time()} </span>{formatDateTime(event.time)}</time
						>
						<span><span class="sr">{ng.spool_usage_history_type()} </span>{event.eventType}</span>
						<bdi
							><span class="sr">{ng.spool_usage_history_change()} </span>{event.delta > 0
								? '+'
								: ''}{event.delta.toFixed(1)} g</bdi
						>
						{#if event.comment}<p dir="auto">
								<span class="sr">{ng.spool_usage_history_comment()} </span>{event.comment}
							</p>{/if}
					</li>
				{/each}
			</ol>
		{/if}
	{/if}
</details>

<style>
	.sr {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip-path: inset(50%);
	}
	details {
		padding: 0 20px;
		border-bottom: 1px solid var(--border-soft);
		font-size: 13px;
	}
	summary {
		cursor: pointer;
		padding-block: 16px;
		font-weight: 600;
	}
	ol {
		list-style: none;
		padding: 0;
		margin: 0 0 12px;
	}
	li {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 4px 12px;
		padding-block: 10px;
		border-top: 1px solid var(--border-soft);
	}
	time {
		flex: 1 1 100%;
		color: var(--text-dim);
		font-size: 12px;
	}
	bdi {
		margin-inline-start: auto;
		font-variant-numeric: tabular-nums;
	}
	p {
		margin: 4px 0 8px;
		width: 100%;
		overflow-wrap: anywhere;
		white-space: pre-wrap;
	}
	.pager {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		justify-content: space-between;
		gap: 6px;
		margin-bottom: 10px;
	}
	button {
		background: var(--input-bg);
		border: 1px solid var(--border-input);
		color: var(--text);
		border-radius: var(--radius);
		padding: 8px;
		font: inherit;
		cursor: pointer;
	}
	button:disabled {
		opacity: 0.55;
		cursor: default;
	}
</style>
