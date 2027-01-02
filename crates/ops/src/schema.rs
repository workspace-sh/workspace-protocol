//! The part of JSON Schema operations use to say what they take, and the
//! check of an input against it. MCP and App Intents are given the schema as
//! it is; the check runs before an operation does, so an operation can trust
//! its input's shape, whatever sent it.
//!
//! The keywords read: `type` (string, integer, boolean, array, object),
//! `enum`, `minLength`, `maxLength` (in characters), `minimum`, `maximum`,
//! `items`, `minItems`, `maxItems`, `properties`, `required`, and
//! `additionalProperties: false`.

use serde_json::Value as J;

fn number(schema: &J, key: &str) -> Option<f64> {
    schema.get(key).and_then(J::as_f64)
}

/// Why `value` doesn't fit `schema`, or `None` if it does. `at` names where,
/// for the message.
pub fn mismatch(schema: &J, value: &J, at: &str) -> Option<String> {
    match schema.get("type").and_then(J::as_str) {
        Some("string") => {
            let Some(text) = value.as_str() else {
                return Some(format!("{at} should be text"));
            };
            if let Some(choices) = schema.get("enum").and_then(J::as_array) {
                if !choices.iter().any(|c| c.as_str() == Some(text)) {
                    let named: Vec<&str> = choices.iter().filter_map(J::as_str).collect();
                    return Some(format!("{at} should be one of {}", named.join(", ")));
                }
            }
            let length = text.chars().count() as f64;
            if number(schema, "minLength").is_some_and(|min| length < min) {
                return Some(format!("{at} is empty"));
            }
            if let Some(max) = number(schema, "maxLength").filter(|max| length > *max) {
                return Some(format!("{at} is longer than {max} characters"));
            }
            None
        }
        Some("integer") => {
            let whole = value.is_i64()
                || value.is_u64()
                || value
                    .as_f64()
                    .is_some_and(|f| f.is_finite() && f.fract() == 0.0);
            let Some(n) = value.as_f64().filter(|_| whole) else {
                return Some(format!("{at} should be a whole number"));
            };
            if let Some(min) = number(schema, "minimum").filter(|min| n < *min) {
                return Some(format!("{at} should be at least {min}"));
            }
            if let Some(max) = number(schema, "maximum").filter(|max| n > *max) {
                return Some(format!("{at} should be at most {max}"));
            }
            None
        }
        Some("boolean") => (!value.is_boolean()).then(|| format!("{at} should be true or false")),
        Some("array") => {
            let Some(list) = value.as_array() else {
                return Some(format!("{at} should be a list"));
            };
            let length = list.len() as f64;
            if let Some(min) = number(schema, "minItems").filter(|min| length < *min) {
                return Some(format!("{at} should have at least {min}"));
            }
            if let Some(max) = number(schema, "maxItems").filter(|max| length > *max) {
                return Some(format!("{at} should have at most {max}"));
            }
            let items = schema.get("items")?;
            list.iter()
                .enumerate()
                .find_map(|(i, item)| mismatch(items, item, &format!("{at}[{i}]")))
        }
        Some("object") => {
            let Some(record) = value.as_object() else {
                return Some(format!("{at} should be an object"));
            };
            let required = schema.get("required").and_then(J::as_array);
            for key in required.into_iter().flatten().filter_map(J::as_str) {
                if !record.contains_key(key) {
                    return Some(format!("{at}.{key} is missing"));
                }
            }
            let properties = schema.get("properties").and_then(J::as_object);
            let closed = schema.get("additionalProperties") == Some(&J::Bool(false));
            for (key, v) in record {
                match properties.and_then(|p| p.get(key)) {
                    Some(property) => {
                        if let Some(wrong) = mismatch(property, v, &format!("{at}.{key}")) {
                            return Some(wrong);
                        }
                    }
                    None if closed => {
                        return Some(format!("{at}.{key} isn't something this takes"));
                    }
                    None => {}
                }
            }
            None
        }
        // A schema this crate didn't write: nothing to hold the value to.
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn says_where_and_why() {
        let schema = json!({
            "type": "object",
            "properties": {
                "name": {"type": "string", "minLength": 1, "maxLength": 3},
                "n": {"type": "integer", "minimum": 1, "maximum": 500},
                "on": {"type": "boolean"},
                "list": {"type": "array", "minItems": 1, "items": {"type": "string", "enum": ["a", "b"]}},
                "any": {"type": "object", "properties": {}},
            },
            "required": ["name"],
            "additionalProperties": false,
        });
        let wrong = |v: J| mismatch(&schema, &v, "input");
        assert_eq!(
            wrong(json!({"name": "abc", "n": 2, "on": true, "list": ["a"], "any": {"x": 1}})),
            None
        );
        assert_eq!(wrong(json!([])).unwrap(), "input should be an object");
        assert_eq!(wrong(json!({})).unwrap(), "input.name is missing");
        assert_eq!(
            wrong(json!({"name": 1})).unwrap(),
            "input.name should be text"
        );
        assert_eq!(wrong(json!({"name": ""})).unwrap(), "input.name is empty");
        assert_eq!(
            wrong(json!({"name": "abcd"})).unwrap(),
            "input.name is longer than 3 characters"
        );
        // Length is in characters, not bytes.
        assert_eq!(wrong(json!({"name": "✓✓✓"})), None);
        assert_eq!(
            wrong(json!({"name": "a", "n": 1.5})).unwrap(),
            "input.n should be a whole number"
        );
        assert_eq!(wrong(json!({"name": "a", "n": 2.0})), None);
        assert_eq!(
            wrong(json!({"name": "a", "n": 0})).unwrap(),
            "input.n should be at least 1"
        );
        assert_eq!(
            wrong(json!({"name": "a", "n": 10000})).unwrap(),
            "input.n should be at most 500"
        );
        assert_eq!(
            wrong(json!({"name": "a", "on": "yes"})).unwrap(),
            "input.on should be true or false"
        );
        assert_eq!(
            wrong(json!({"name": "a", "list": []})).unwrap(),
            "input.list should have at least 1"
        );
        assert_eq!(
            wrong(json!({"name": "a", "list": ["a", "c"]})).unwrap(),
            "input.list[1] should be one of a, b"
        );
        assert_eq!(
            wrong(json!({"name": "a", "extra": 1})).unwrap(),
            "input.extra isn't something this takes"
        );
    }
}
