//! A constructive steady-state balance for one solid-item conveyor trunk.
//! Each splitter divides equally among free outputs. A tree of two- and
//! three-way splitters can make equal lanes; mergers group those lanes or
//! feed unused lanes back ahead of the tree. Neither this proof nor its
//! failure estimates available build space, start-up, or blocked outlets.

use serde::Serialize;

use crate::shared::gamedata::types::BeltTier;

pub(crate) const SPLITTER_UNLOCK_TIER: u8 = 1;
const MAX_LANES: u32 = 36;
// The same tolerance as the planner's flow comparisons.
const RATE_EPS: f64 = crate::features::planner::domain::FLOW_EPS_IPM as f64;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BeltSplitLayout {
    pub splitter_stages: Vec<u8>,
    pub outlet_lanes: Vec<u32>,
    pub feedback_lanes: u32,
    pub feedback_ipm: f64,
    pub trunk_ipm: f64,
    pub belt_mark: u8,
}

#[derive(Debug, PartialEq)]
pub(crate) enum BeltSplit {
    Short { missing_ipm: f64 },
    SingleLine,
    RequiresSplitters,
    Layout(BeltSplitLayout),
    NeedsReview,
}

/// The last outlet, when needed, is unallocated production. A proof
/// assigns each outlet whole lanes, with flow (production / live lanes)
/// on each lane. The trunk must also carry all the recirculating lanes.
pub(crate) fn assess_belt_split(
    production_ipm: f64,
    outlets_ipm: &[f64],
    belt_tiers: &[BeltTier],
    tier: u8,
) -> BeltSplit {
    if !production_ipm.is_finite()
        || production_ipm < 0.0
        || outlets_ipm
            .iter()
            .any(|rate| !rate.is_finite() || *rate <= 0.0)
    {
        return BeltSplit::NeedsReview;
    }
    let remainder_ipm = production_ipm - outlets_ipm.iter().sum::<f64>();
    if remainder_ipm < -RATE_EPS {
        return BeltSplit::Short {
            missing_ipm: -remainder_ipm,
        };
    }
    let belt_for = |trunk_ipm: f64| {
        belt_tiers
            .iter()
            .filter(|belt| {
                belt.unlock_tier <= tier && trunk_ipm <= f64::from(belt.items_per_minute)
            })
            .min_by_key(|belt| belt.items_per_minute)
    };
    let remainder = (remainder_ipm > RATE_EPS).then_some(remainder_ipm);
    if outlets_ipm.len() + usize::from(remainder.is_some()) <= 1 {
        return if belt_for(production_ipm).is_some() {
            BeltSplit::SingleLine
        } else {
            BeltSplit::NeedsReview
        };
    }
    if tier < SPLITTER_UNLOCK_TIER {
        return BeltSplit::RequiresSplitters;
    }

    let Some(outlets) = outlets_ipm
        .iter()
        .copied()
        .chain(remainder)
        .map(whole_hundredths)
        .collect::<Option<Vec<_>>>()
    else {
        return BeltSplit::NeedsReview;
    };
    let Some(production) = whole_hundredths(production_ipm) else {
        return BeltSplit::NeedsReview;
    };
    if outlets.iter().sum::<u64>() != production {
        return BeltSplit::NeedsReview;
    }
    let divisor = outlets.iter().copied().fold(production, gcd);
    let base_lanes = production / divisor;

    let Some((lanes, twos, threes, scale, lane_ipm, belt)) = splitter_trees()
        .filter_map(|(lanes, twos, threes)| {
            // A larger tree can spend a smaller share of its throughput on
            // feedback. Fill as many lanes as this tree can take at the exact ratio.
            let scale = u64::from(lanes) / base_lanes;
            if scale == 0 {
                return None;
            }
            let lane_ipm = divisor as f64 / scale as f64 / 100.0;
            let trunk_ipm = f64::from(lanes) * lane_ipm;
            let belt = belt_for(trunk_ipm.max(production_ipm))?;
            Some((lanes, twos, threes, scale, lane_ipm, belt))
        })
        .min_by_key(|(lanes, ..)| *lanes)
    else {
        return BeltSplit::NeedsReview;
    };

    let trunk_ipm = f64::from(lanes) * lane_ipm;
    let feedback_lanes = lanes - (base_lanes * scale) as u32;
    BeltSplit::Layout(BeltSplitLayout {
        splitter_stages: [vec![2; twos as usize], vec![3; threes as usize]].concat(),
        outlet_lanes: outlets
            .iter()
            .map(|rate| (rate / divisor * scale) as u32)
            .collect(),
        feedback_lanes,
        feedback_ipm: f64::from(feedback_lanes) * lane_ipm,
        trunk_ipm,
        belt_mark: belt.mark,
    })
}

/// Try a simpler topology by routing excess production to its own
/// outlet instead of feeding lanes back. This is a candidate rate, and
/// still has to be checked against the factory's actual machines and
/// supply if the player takes it up.
pub(crate) fn suggest_belt_overproduction(
    production_ipm: f64,
    outlets_ipm: &[f64],
    belt_tiers: &[BeltTier],
    tier: u8,
) -> Option<f64> {
    if tier < SPLITTER_UNLOCK_TIER || outlets_ipm.is_empty() {
        return None;
    }

    let trunk_capacity = belt_tiers
        .iter()
        .filter(|belt| belt.unlock_tier <= tier)
        .map(|belt| f64::from(belt.items_per_minute))
        .max_by(f64::total_cmp)?;
    let outlets = outlets_ipm
        .iter()
        .copied()
        .map(whole_hundredths)
        .collect::<Option<Vec<_>>>()?;
    let demand: u64 = outlets.iter().sum();

    splitter_trees()
        .flat_map(|(lanes, _, _)| (1..lanes).map(move |used| (u64::from(lanes), u64::from(used))))
        .filter(|(_, used)| outlets.iter().all(|rate| (rate * used) % demand == 0))
        .filter_map(|(lanes, used)| {
            let candidate = lanes * demand;
            (candidate % used == 0).then(|| (candidate / used) as f64 / 100.0)
        })
        .filter(|&ipm| ipm > production_ipm + RATE_EPS && ipm <= trunk_capacity)
        .min_by(f64::total_cmp)
}

fn splitter_trees() -> impl Iterator<Item = (u32, u32, u32)> {
    (0..=5)
        .flat_map(|twos| {
            (0..=3).map(move |threes| (2_u32.pow(twos) * 3_u32.pow(threes), twos, threes))
        })
        .filter(|(lanes, _, _)| *lanes <= MAX_LANES)
}

fn whole_hundredths(ipm: f64) -> Option<u64> {
    let cents = (ipm * 100.0).round();
    // The planner can generate more precise real machine rates than the
    // saved links carry. Don't claim an exact ratio by rounding those away.
    if !(1.0..=f64::from(u32::MAX)).contains(&cents) || (ipm - cents / 100.0).abs() > RATE_EPS {
        return None;
    }
    Some(cents as u64)
}

fn gcd(mut a: u64, mut b: u64) -> u64 {
    while b != 0 {
        (a, b) = (b, a % b);
    }
    a
}

#[cfg(test)]
mod tests {
    use super::*;

    fn belts() -> [BeltTier; 2] {
        [
            BeltTier {
                mark: 1,
                items_per_minute: 60,
                unlock_tier: 0,
            },
            BeltTier {
                mark: 2,
                items_per_minute: 120,
                unlock_tier: 2,
            },
        ]
    }

    #[test]
    fn five_to_two_uses_six_lanes_with_one_return() {
        let BeltSplit::Layout(layout) = assess_belt_split(5.0, &[2.0], &belts(), 1) else {
            panic!("expected an exact split with an outlet for the unused 3/min");
        };
        assert_eq!(layout.splitter_stages, [2, 3]);
        assert_eq!(layout.outlet_lanes, [2, 3]);
        assert_eq!(layout.feedback_lanes, 1);
        assert_eq!(layout.feedback_ipm, 1.0);
        assert_eq!(layout.trunk_ipm, 6.0);
        assert_eq!(layout.belt_mark, 1);
    }

    #[test]
    fn a_larger_tree_can_keep_the_same_ratio_on_a_slower_belt() {
        let BeltSplit::Layout(layout) = assess_belt_split(55.0, &[22.0, 33.0], &belts(), 1) else {
            panic!("one feedback lane out of sixteen fits an Mk.1 belt");
        };
        assert_eq!(layout.splitter_stages, [2, 2, 2, 2]);
        assert_eq!(layout.outlet_lanes, [6, 9]);
        assert_eq!(layout.feedback_lanes, 1);
        assert_eq!(layout.belt_mark, 1);
        assert!((layout.trunk_ipm - 58.666_667).abs() < RATE_EPS);
    }

    #[test]
    fn reports_separate_production_tier_and_trunk_constraints() {
        assert_eq!(
            assess_belt_split(5.0, &[2.0, 1.0, 6.0], &belts(), 1),
            BeltSplit::Short { missing_ipm: 4.0 },
        );
        assert_eq!(
            assess_belt_split(5.0, &[2.0, 3.0], &belts(), 0),
            BeltSplit::RequiresSplitters
        );
        assert_eq!(
            assess_belt_split(60.0, &[24.0, 36.0], &belts(), 1),
            BeltSplit::NeedsReview
        );
        let BeltSplit::Layout(layout) = assess_belt_split(60.0, &[24.0, 36.0], &belts(), 2) else {
            panic!("the 72/min trunk fits Mk.2");
        };
        assert_eq!(layout.trunk_ipm, 72.0);
        assert_eq!(layout.belt_mark, 2);
    }

    #[test]
    fn equal_splits_need_no_feedback_and_large_ratios_can_need_manual_review() {
        let BeltSplit::Layout(layout) = assess_belt_split(12.0, &[4.0, 4.0, 4.0], &belts(), 1)
        else {
            panic!("ordinary three-way split should fit");
        };
        assert_eq!(layout.splitter_stages, [3]);
        assert_eq!(layout.outlet_lanes, [1, 1, 1]);
        assert_eq!(layout.feedback_lanes, 0);
        assert_eq!(
            assess_belt_split(5.0, &[1.01, 3.99], &belts(), 1),
            BeltSplit::NeedsReview
        );
        assert_eq!(
            assess_belt_split(5.004, &[2.0, 3.0], &belts(), 1),
            BeltSplit::NeedsReview
        );
    }

    #[test]
    fn overproduction_suggestion_preserves_the_outlet_rates() {
        let production = suggest_belt_overproduction(5.35, &[2.0], &belts(), 1)
            .expect("a simple split with surplus");
        assert_eq!(production, 5.4);
        let BeltSplit::Layout(layout) = assess_belt_split(production, &[2.0], &belts(), 1) else {
            panic!("suggested production must fit");
        };
        assert_eq!(layout.outlet_lanes, [10, 17]);
        assert_eq!(layout.feedback_lanes, 0);
        assert_eq!(
            suggest_belt_overproduction(60.0, &[24.0, 36.0], &belts(), 1),
            None
        );
        assert_eq!(suggest_belt_overproduction(5.35, &[2.0], &belts(), 0), None);
    }
}
