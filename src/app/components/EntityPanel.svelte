<script lang="ts">
  import { ROLES, type Role } from '../../core/types';
  import { session } from '../state.svelte';

  let mergeSelections = $state<Record<string, string>>({});

  const detById = $derived(new Map(session.detections.map((d) => [d.id, d])));
</script>

<section style="padding: 1rem; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; height: 100%; overflow-y: auto;">
  <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.9rem;">
    <div>
      <h2 style="margin: 0; font-size: 1.05rem;">Session Entities &amp; Role Assignment</h2>
      <p style="margin: 0.2rem 0 0; font-size: 0.83rem; color: var(--text-muted);">
        Assign roles so placeholders stay semantic across all documents (<code>[[TAXPAYER]]</code>, <code>[[SPOUSE]]</code>, <code>[[EMPLOYER_1]]</code>, <code>[[SSN_TAXPAYER]]</code>).
      </p>
    </div>
    <span style="font-size: 0.82rem; color: var(--text-muted);">{session.entities.length} entities</span>
  </div>

  {#if session.entities.length === 0}
    <p style="color: var(--text-muted); font-size: 0.9rem;">Load a document to inspect grouped entities.</p>
  {:else}
    <div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(340px, 1fr)); gap: 0.75rem;">
      {#each session.entities as ent (ent.id)}
        <div style="padding: 0.75rem; border-radius: 8px; background: var(--bg-elevated); border: 1px solid var(--border); display: flex; flex-direction: column; gap: 0.55rem;">
          <div style="display: flex; justify-content: space-between; align-items: center; gap: 0.5rem;">
            <div>
              <strong style="font-size: 0.95rem;">{ent.displayName}</strong>
              <div><code style="color: var(--accent); font-size: 0.8rem;">{ent.tag}</code></div>
            </div>

            <select
              aria-label="Entity role"
              value={ent.role}
              onchange={(e) => session.setEntityRole(ent.id, (e.currentTarget as HTMLSelectElement).value as Role)}
              style="font-size: 0.8rem;"
            >
              {#each ROLES as r}
                <option value={r}>{r}</option>
              {/each}
            </select>
          </div>

          <div style="display: flex; flex-direction: column; gap: 0.3rem; font-size: 0.8rem;">
            {#each ent.detectionIds as detId (detId)}
              {@const det = detById.get(detId)}
              {#if det}
                <div style="display: flex; justify-content: space-between; align-items: center; gap: 0.4rem; padding: 0.25rem 0.45rem; background: var(--bg-input); border-radius: 4px;">
                  <span>
                    <strong style="color: var(--text-muted); font-size: 0.72rem;">{det.type}:</strong>
                    {det.text}
                    <code style="color: var(--accent); font-size: 0.72rem; margin-left: 0.25rem;">
                      → {session.tagForDetection(det)}
                    </code>
                  </span>
                  {#if ent.detectionIds.length > 1}
                    <button
                      type="button"
                      onclick={() => session.splitFromEntity(ent.id, detId)}
                      style="padding: 0.1rem 0.35rem; font-size: 0.7rem;"
                      title="Split this item into its own separate entity"
                    >
                      Split
                    </button>
                  {/if}
                </div>
              {/if}
            {/each}
          </div>

          {#if session.entities.length > 1}
            <div style="display: flex; gap: 0.35rem; align-items: center; margin-top: auto; padding-top: 0.35rem; border-top: 1px solid var(--border); font-size: 0.76rem;">
              <select
                value={mergeSelections[ent.id] ?? ''}
                onchange={(e) => (mergeSelections[ent.id] = (e.currentTarget as HTMLSelectElement).value)}
                style="flex: 1; font-size: 0.76rem;"
              >
                <option value="">Merge another entity into {ent.tag}…</option>
                {#each session.entities.filter((other) => other.id !== ent.id) as other}
                  <option value={other.id}>{other.displayName} ({other.tag})</option>
                {/each}
              </select>
              <button
                type="button"
                disabled={!mergeSelections[ent.id]}
                onclick={() => {
                  const src = mergeSelections[ent.id];
                  if (src) {
                    session.mergeTwoEntities(ent.id, src);
                    mergeSelections[ent.id] = '';
                  }
                }}
                style="padding: 0.22rem 0.5rem; font-size: 0.75rem;"
              >
                Merge
              </button>
            </div>
          {/if}
        </div>
      {/each}
    </div>
  {/if}
</section>
