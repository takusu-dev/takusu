//! Follow-up questions after an explicit task postponement.

/// Short snoozes should not interrupt the user with a reason question.
pub fn should_ask_postpone_reason(snooze_minutes: i64) -> bool {
    snooze_minutes > 30
}

pub fn postpone_reason_check_in(task_title: &str) -> String {
    format!(
        "{}をずらしました。なにか詰まってる? それとも時間だけ?",
        task_title
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_snooze_does_not_ask_a_reason() {
        for minutes in [0, 10, 30] {
            assert!(!should_ask_postpone_reason(minutes));
        }
        assert!(should_ask_postpone_reason(31));
    }
}
