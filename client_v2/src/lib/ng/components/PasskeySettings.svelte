<script lang="ts">
	import { onMount } from 'svelte';
	import Button from '$components/Button.svelte';
	import ConfirmDialog from '$components/ConfirmDialog.svelte';
	import * as m from '$lib/paraglide/messages';
	import { ng } from '$lib/ng/i18n';
	import { apiErrorMessage } from '$lib/ng/errors';
	import { getJson, putJson, deleteResource } from '$lib/api/http';
	import { canUsePasskeys, credentialsPath, registerPasskey, type Passkey } from '$lib/ng/passkeys';
	import NgSettingsSection from './NgSettingsSection.svelte';

	let passkeys = $state<Passkey[]>();
	let label = $state('');
	let editing = $state<Passkey | null>(null);
	let deleting = $state<Passkey | null>(null);
	let busy = $state(false);
	let error = $state('');

	async function refresh() {
		passkeys = await getJson<Passkey[]>(credentialsPath);
	}

	onMount(() => {
		refresh().catch((e) => {
			error = apiErrorMessage(e);
		});
	});

	async function change(action: () => Promise<void>) {
		if (busy) return;
		busy = true;
		error = '';
		try {
			await action();
			await refresh();
		} catch (e) {
			error = apiErrorMessage(e);
		} finally {
			busy = false;
		}
	}

	function rename() {
		if (!editing) return;
		const { id, label } = editing;
		return change(async () => {
			await putJson(credentialsPath + '/' + id, { label: label.trim() });
			editing = null;
		});
	}

	function remove() {
		if (!deleting) return;
		const { id } = deleting;
		return change(async () => {
			try {
				await deleteResource(credentialsPath + '/' + id);
			} finally {
				deleting = null;
			}
		});
	}
</script>

<NgSettingsSection title={ng.auth_passkeys_title()}>
	{#if passkeys?.length === 0}
		<p class="empty">{ng.auth_passkeys_empty()}</p>
	{:else if passkeys}
		<ul class="list">
			{#each passkeys as key (key.id)}
				<li class="item">
					<strong>{key.label}</strong>
					<span class="dates"
						>{ng.auth_passkeys_created()}: {new Date(key.created).toLocaleDateString()} ·
						{ng.auth_passkeys_last_used()}: {key.last_used
							? new Date(key.last_used).toLocaleDateString()
							: ng.auth_passkeys_never()}</span
					>
					<div class="controls">
						{#if editing?.id === key.id}
							<input
								aria-label={ng.auth_passkeys_new_name()}
								maxlength={80}
								bind:value={editing.label}
								disabled={busy}
							/>
							<Button variant="outline" disabled={busy || !editing.label.trim()} onclick={rename}
								>{m['buttons.save']()}</Button
							>
							<Button variant="outline" disabled={busy} onclick={() => (editing = null)}
								>{m['buttons.cancel']()}</Button
							>
						{:else}
							<Button variant="outline" disabled={busy} onclick={() => (editing = { ...key })}
								>{ng.auth_passkeys_rename()}</Button
							>
							<Button variant="danger-ghost" disabled={busy} onclick={() => (deleting = key)}
								>{m['buttons.delete']()}</Button
							>
						{/if}
					</div>
				</li>
			{/each}
		</ul>
	{/if}
	{#if canUsePasskeys()}
		<form
			class="controls add"
			onsubmit={(e) => {
				e.preventDefault();
				change(async () => {
					await registerPasskey(label.trim());
					label = '';
				});
			}}
		>
			<input
				aria-label={ng.auth_passkeys_name()}
				placeholder={ng.auth_passkeys_name()}
				maxlength={80}
				bind:value={label}
				disabled={busy}
			/>
			<Button variant="outline" type="submit" disabled={busy || !label.trim()}
				>{ng.auth_passkeys_add()}</Button
			>
		</form>
	{/if}
	{#if error}<p class="error" role="alert">{error}</p>{/if}
</NgSettingsSection>

<ConfirmDialog
	open={deleting !== null}
	{busy}
	title={ng.auth_passkeys_delete_confirm()}
	lines={deleting ? [deleting.label] : []}
	confirmLabel={m['buttons.delete']()}
	onconfirm={remove}
	onclose={() => (deleting = null)}
/>

<style>
	.controls {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
	}
	.add,
	.error {
		padding: 10px 14px;
	}
	input {
		max-width: 100%;
		min-width: 0;
		padding: 6px 8px;
		border-radius: var(--radius-md);
		border: 1px solid var(--border-strong);
		background: var(--bg);
		color: var(--text);
		font: inherit;
	}
	.dates {
		color: var(--text-dim);
	}
	.error {
		color: var(--danger);
	}
</style>
