//! When a schedule is due. This accepts the cron dialect and time zones of
//! Wharfie's `schedule-definition.js` and finds the same minutes, which
//! `apps/identity.test.mjs` checks.
use anyhow::{Context, Result, ensure};
use jiff::{
    Timestamp,
    tz::{Offset, TimeZone},
};

pub const MINUTE_MS: u64 = 60_000;
const DAY_MS: i64 = 86_400_000;
/// 366 days. A longer window is refused, never evaluated in part.
pub const MAX_WINDOW: u64 = 366 * 24 * 60;

/// The canonical names in the pinned Node. The zone's rules come from this
/// executable too, so an update of the host's tzdata can't move a schedule.
const ZONES: &str = include_str!("zones.txt");

/// The start of the minute that contains `now`.
pub fn minute(now: u64) -> u64 {
    now - now % MINUTE_MS
}

/// One bit for each value that a field selects.
struct Cron {
    minute: u64,
    hour: u64,
    day: u64,
    month: u64,
    weekday: u64,
    /// If both kinds of day are restricted, either may match.
    either_day: bool,
}

fn field(text: &str, name: &str, first: u32, last: u32) -> Result<u64> {
    let all = (first..=last).fold(0, |set, value| set | 1 << value);
    if text == "*" {
        return Ok(all);
    }
    let mut set = 0;
    for word in text.split(',') {
        let value: Option<u32> = word.parse().ok();
        // "+5" and "05" are numbers too.
        let value = value.filter(|value| value.to_string() == word);
        let value = value.with_context(|| format!("{name} must be * or numbers with commas"))?;
        ensure!(
            (first..=last).contains(&value),
            "{name} must be from {first} to {last}"
        );
        ensure!(set >> value == 0, "{name} must be in ascending order");
        set |= 1 << value;
    }
    ensure!(set != all, "{name} must be * instead of every value");
    Ok(set)
}

impl Cron {
    fn parse(text: &str) -> Result<Self> {
        let fields: Vec<_> = text.split(' ').collect();
        let [minute, hour, day, month, weekday] = fields[..] else {
            anyhow::bail!("expected five fields with one space between them");
        };
        let cron = Self {
            minute: field(minute, "minute", 0, 59)?,
            hour: field(hour, "hour", 0, 23)?,
            day: field(day, "day of month", 1, 31)?,
            month: field(month, "month", 1, 12)?,
            weekday: field(weekday, "day of week", 0, 6)?,
            either_day: day != "*" && weekday != "*",
        };
        if day != "*" {
            let longest = (1..=12)
                .filter(|month| cron.month >> month & 1 == 1)
                .map(|month| match month {
                    2 => 29,
                    4 | 6 | 9 | 11 => 30,
                    _ => 31,
                });
            let longest = longest.max().unwrap_or_default();
            ensure!(
                cron.day >> (longest + 1) == 0,
                "day of month {} is in none of these months",
                cron.day.ilog2()
            );
        }
        Ok(cron)
    }

    /// `wall` is a civil time, written as if it were UTC.
    fn matches(&self, wall: i64) -> Result<bool> {
        let minutes = wall.div_euclid(MINUTE_MS as i64);
        let has = |set: u64, value: i64| set >> value & 1 == 1;
        if !has(self.minute, minutes.rem_euclid(60))
            || !has(self.hour, minutes.div_euclid(60).rem_euclid(24))
        {
            return Ok(false);
        }
        let date = Offset::UTC.to_datetime(Timestamp::from_millisecond(wall)?);
        let day = has(self.day, date.day().into());
        let weekday = date.weekday().to_sunday_zero_offset();
        let weekday = has(self.weekday, weekday.into());
        Ok(has(self.month, date.month().into())
            && if self.either_day {
                day || weekday
            } else {
                day && weekday
            })
    }
}

/// A change of the UTC offset, in milliseconds.
struct Change {
    at: i64,
    before: i64,
    after: i64,
}

fn milliseconds(offset: Offset) -> Result<i64> {
    let seconds = i64::from(offset.seconds());
    ensure!(seconds % 60 == 0, "an offset with seconds is not supported");
    Ok(seconds * 1000)
}

/// The newest due minute of a window, and what it stands for.
#[derive(Debug, Default, PartialEq)]
pub struct Due {
    pub latest: Option<u64>,
    /// Earlier due minutes, which will never run.
    pub skipped: u64,
    /// The first and the last of those.
    pub between: Option<(u64, u64)>,
}

/// A cron expression in UTC or in one pinned time zone.
pub struct Calendar {
    cron: Cron,
    zone: Option<TimeZone>,
}

impl Calendar {
    pub fn new(cron: &str, zone: Option<&str>) -> Result<Self> {
        let cron = Cron::parse(cron).with_context(|| format!("cron {cron:?}"))?;
        let zone = zone.filter(|name| *name != "UTC").map(|name| {
            let known = ZONES.lines().any(|zone| zone == name);
            let data = jiff_tzdb::get(name).filter(|_| known);
            let (_, data) = data.with_context(|| {
                format!("timeZone {name:?} is not UTC or a canonical IANA name known to Wharfie")
            })?;
            Ok::<_, anyhow::Error>(TimeZone::tzif(name, data)?)
        });
        Ok(Self {
            cron,
            zone: zone.transpose()?,
        })
    }

    /// The offset at `from`, and every change of it until `through`.
    fn offsets(&self, from: i64, through: i64) -> Result<(i64, Vec<Change>)> {
        let Some(zone) = &self.zone else {
            return Ok((0, vec![]));
        };
        let from = Timestamp::from_millisecond(from)?;
        let first = milliseconds(zone.to_offset(from))?;
        let mut before = first;
        let mut changes = Vec::new();
        for transition in zone.following(from) {
            let at = transition.timestamp().as_millisecond();
            if at > through {
                break;
            }
            let after = milliseconds(transition.offset())?;
            // Others only change the name of the zone.
            if after != before {
                ensure!(
                    at % MINUTE_MS as i64 == 0,
                    "an offset that changes within a minute is not supported"
                );
                changes.push(Change { at, before, after });
                before = after;
            }
        }
        Ok((first, changes))
    }

    /// Find the due minutes after `after` and up to `through`. A civil time
    /// that repeats is due at its first instant only. One that is left out is
    /// due at the first instant after the gap, together with that minute.
    pub fn due(&self, after: u64, through: u64) -> Result<Due> {
        let count = (through / MINUTE_MS).saturating_sub(after / MINUTE_MS);
        ensure!(
            count <= MAX_WINDOW,
            "{count} minutes have passed since it was last observed, and at most {MAX_WINDOW} \
             can be caught up"
        );
        let first = i64::try_from(minute(after) + MINUTE_MS)?;
        let through = i64::try_from(minute(through))?;
        let mut due = Due::default();
        // A repeated hour may have begun on the day before.
        let (mut offset, changes) = self.offsets(first - DAY_MS, through)?;
        let mut changes = changes.into_iter().peekable();
        let mut repeated_until = i64::MIN;
        for at in (first..=through).step_by(MINUTE_MS as usize) {
            let mut found = false;
            while let Some(change) = changes.next_if(|change| change.at <= at) {
                offset = change.after;
                repeated_until = repeated_until.max(change.at + change.before - change.after);
                if change.at == at {
                    for missing in (change.before..change.after).step_by(MINUTE_MS as usize) {
                        found = found || self.cron.matches(at + missing)?;
                    }
                }
            }
            if at < repeated_until || !(found || self.cron.matches(at + offset)?) {
                continue;
            }
            if let Some(earlier) = due.latest.replace(at as u64) {
                due.skipped += 1;
                let (first, _) = due.between.unwrap_or((earlier, earlier));
                due.between = Some((first, earlier));
            }
        }
        Ok(due)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(text: &str) -> u64 {
        let time: Timestamp = text.parse().unwrap();
        time.as_millisecond().try_into().unwrap()
    }

    /// Every due minute of a window, as UTC.
    fn all(cron: &str, zone: Option<&str>, after: &str, through: &str) -> Vec<String> {
        let calendar = Calendar::new(cron, zone).unwrap();
        let mut minutes = Vec::new();
        let mut from = at(after);
        while from < at(through) {
            let next = from + MINUTE_MS;
            if let Some(minute) = calendar.due(from, next).unwrap().latest {
                let minute = Timestamp::from_millisecond(minute as i64).unwrap();
                minutes.push(minute.strftime("%dT%H:%M").to_string());
            }
            from = next;
        }
        // Where the search begins must not matter.
        let whole = calendar.due(at(after), at(through)).unwrap();
        assert_eq!(
            whole.skipped + u64::from(whole.latest.is_some()),
            minutes.len() as u64
        );
        minutes
    }

    #[test]
    fn only_the_canonical_spelling_of_a_cron_expression_is_accepted() {
        for cron in [
            "* * * * *",
            "0 0 * * *",
            "0,15,30,45 0,12 1,15,31 1,6,12 0,6",
            "59 23 31 12 6",
            "0 0 29 2 *",
        ] {
            assert!(Calendar::new(cron, None).is_ok(), "{cron}");
        }
        let every_minute = (0..60).map(|n| n.to_string()).collect::<Vec<_>>();
        for (cron, reason) in [
            ("", "five fields"),
            ("* * * *", "five fields"),
            ("* * * * * *", "five fields"),
            ("*  * * * *", "five fields"),
            (" * * * * *", "five fields"),
            ("*\t* * * *", "five fields"),
            ("01 * * * *", "minute must be * or numbers"),
            ("+1 * * * *", "minute must be * or numbers"),
            ("-1 * * * *", "minute must be * or numbers"),
            ("0, * * * *", "minute must be * or numbers"),
            ("0-5 * * * *", "minute must be * or numbers"),
            ("*/5 * * * *", "minute must be * or numbers"),
            ("99999999999 * * * *", "minute must be * or numbers"),
            ("@daily * * * *", "minute must be * or numbers"),
            ("60 * * * *", "minute must be from 0 to 59"),
            ("0 24 * * *", "hour must be from 0 to 23"),
            ("0 0 0 * *", "day of month must be from 1 to 31"),
            ("0 0 * 0 *", "month must be from 1 to 12"),
            ("0 0 * jan *", "month must be * or numbers"),
            ("0 0 * * 7", "day of week must be from 0 to 6"),
            ("0,0 * * * *", "ascending"),
            ("15,0 * * * *", "ascending"),
            ("0 0 * * 0,1,2,3,4,5,6", "must be * instead"),
            (
                &format!("{} * * * *", every_minute.join(",")),
                "must be * instead",
            ),
            ("0 0 29,30 2 *", "day of month 30 is in none"),
            ("0 0 31 4,6,9,11 *", "day of month 31 is in none"),
        ] {
            let error = Calendar::new(cron, None).err();
            let error = format!("{:#}", error.unwrap_or_else(|| panic!("accepted {cron:?}")));
            assert!(error.contains(reason), "{cron:?}: {error}");
        }
    }

    #[test]
    fn every_listed_zone_is_built_in_and_nothing_else_is_accepted() {
        for zone in ZONES.lines().chain(["UTC"]) {
            let calendar = Calendar::new("0 0 * * *", Some(zone)).unwrap();
            // All of its rules for some years are whole minutes.
            let years = (at("2026-01-01T00:00Z"), at("2040-01-01T00:00Z"));
            calendar.offsets(years.0 as i64, years.1 as i64).unwrap();
        }
        for zone in ["", "utc", "US/Eastern", "america/new_york", "+01:00", "EST"] {
            assert!(Calendar::new("0 0 * * *", Some(zone)).is_err(), "{zone}");
        }
    }

    #[test]
    fn restricted_days_of_both_kinds_are_alternatives() {
        let days = |cron| all(cron, None, "2026-02-01T00:00Z", "2026-02-15T00:00Z");
        // 2026-02-01 was a Sunday.
        assert_eq!(days("0 6 3 * *"), ["03T06:00"]);
        assert_eq!(days("0 6 * * 1"), ["02T06:00", "09T06:00"]);
        assert_eq!(days("0 6 3 * 1"), ["02T06:00", "03T06:00", "09T06:00"]);
        assert_eq!(days("0 6 3 3 1"), [""; 0]);
    }

    #[test]
    fn a_repeated_time_runs_once_and_a_missing_time_runs_after_the_gap() {
        let new_york = Some("America/New_York");
        // 01:00–01:59 came twice, at 05:00Z and at 06:00Z.
        let fold = ("2026-11-01T04:00Z", "2026-11-01T08:00Z");
        assert_eq!(all("30 1 * * *", new_york, fold.0, fold.1), ["01T05:30"]);
        // The start of a window inside the second pass changes nothing.
        let late = "2026-11-01T06:10Z";
        assert_eq!(all("30 1 * * *", new_york, late, fold.1), [""; 0]);
        // 02:00–02:59 never came. Both missing times share one occurrence with
        // 03:00, which is the same instant.
        let gap = ("2026-03-08T06:00Z", "2026-03-08T09:00Z");
        for cron in ["0,30 2 * * *", "0 3 * * *", "0,30 2,3 8 * *"] {
            let minutes = all(cron, new_york, gap.0, gap.1);
            assert_eq!(minutes[0], "08T07:00", "{cron}");
            assert_eq!(minutes.len(), if cron.contains("2,3") { 2 } else { 1 });
        }
        // Half an hour, and at midnight.
        let lord_howe = ("2026-04-04T13:00Z", "2026-04-04T17:00Z");
        assert_eq!(
            all(
                "45 1 * * *",
                Some("Australia/Lord_Howe"),
                lord_howe.0,
                lord_howe.1
            ),
            ["04T14:45"]
        );
        let santiago = ("2026-09-06T00:00Z", "2026-09-07T00:00Z");
        assert_eq!(
            all(
                "0 0 * * *",
                Some("America/Santiago"),
                santiago.0,
                santiago.1
            ),
            ["06T04:00"]
        );
    }

    #[test]
    fn a_window_reports_its_newest_minute_and_every_one_it_skips() -> Result<()> {
        let hourly = Calendar::new("0 * * * *", None)?;
        let noon = at("2026-05-01T12:00Z");
        assert_eq!(hourly.due(noon, noon)?, Due::default());
        assert_eq!(hourly.due(noon, noon + 59 * MINUTE_MS)?, Due::default());
        // Only whole minutes after the first bound count.
        let hour = 60 * MINUTE_MS;
        let one = hourly.due(noon - 1, noon + 59_999)?;
        assert_eq!(
            (one.latest, one.skipped, one.between),
            (Some(noon), 0, None)
        );
        assert_eq!(
            hourly.due(noon, noon + 4 * hour)?,
            Due {
                latest: Some(noon + 4 * hour),
                skipped: 3,
                between: Some((noon + hour, noon + 3 * hour)),
            }
        );
        // A leap day can be further away than the longest window.
        let leap = Calendar::new("0 0 29 2 *", None)?;
        let limit = MAX_WINDOW * MINUTE_MS;
        assert_eq!(leap.due(noon, noon + limit)?, Due::default());
        assert!(leap.due(noon, noon + limit + MINUTE_MS).is_err());
        // A clock that went back is an empty window.
        assert_eq!(hourly.due(noon, noon - hour)?, Due::default());
        Ok(())
    }
}
