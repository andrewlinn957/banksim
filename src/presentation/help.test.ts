import { describe, expect, it } from 'vitest';
import { initialState } from '../config/initialState';
import { baseConfig } from '../config/baseConfig';
import { buildHelpCenterData, getHelpTopic, PLAYER_CONTROL_HELP_TOPICS } from './help';
import { PLAYER_CONTROL_REGISTRY } from '../application/playerControls';

describe('shared player help', () => {
  it('requires every registered control to have existing shared Help topics', () => {
    const data = buildHelpCenterData(initialState, baseConfig);
    expect(Object.keys(PLAYER_CONTROL_HELP_TOPICS).sort()).toEqual(PLAYER_CONTROL_REGISTRY.map(control => control.id).sort());
    for (const topics of Object.values(PLAYER_CONTROL_HELP_TOPICS)) {
      expect(topics.length).toBeGreaterThan(0);
      for (const topic of topics) expect(getHelpTopic(data, topic), topic).toBeDefined();
    }
  });
  it('exposes the same discoverable dynamic topics and category order used by React', () => {
    const data = buildHelpCenterData(initialState, baseConfig);
    const ids = data.topics.map((topic) => topic.id);

    expect(data.categories.map((category) => category.label)).toContain('Risk and regulation');
    expect(ids).toContain('capital-buffer-framework');
    expect(ids).toContain('pillar-2a-srep');
    expect(ids).toContain('uk-leverage-framework');
    expect(getHelpTopic(data, 'capital-buffer-framework')?.title).toBe('Capital conservation, CCyB and O-SII buffers');
    expect(data.introduction).toContain('one month at a time');
  });
});
