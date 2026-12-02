export type OwnedActivity = {
  owner: symbol | null;
  active: boolean;
};

export function updateOwnedActivity(state: OwnedActivity, owner: symbol, active: boolean): OwnedActivity {
  if (active) return { owner, active: true };
  if (state.owner !== owner) return state;
  return { owner: null, active: false };
}
