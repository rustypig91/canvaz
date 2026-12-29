use can_dbc::{AttributeDefinition, AttributeValue, AttributeValueType, Comment, Dbc, NumericValue};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

// Retain the loaded revision, including original numeric spelling, comments and
// whitespace. Inspection must never re-read a possibly replaced file.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Metadata {
    source: String,
    version: String,
    comments: Vec<String>,
    node_comments: BTreeMap<String, String>,
    definitions: Vec<Definition>,
    defaults: BTreeMap<String, String>,
    // DBC object references use the raw BO_ identifier, including bit 31.
    assignments: BTreeMap<String, BTreeMap<String, String>>,
    tables: Vec<(String, Vec<(String, String)>)>,
    groups: Vec<(u32, String, Vec<String>)>,
    variables: Vec<Variable>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Definition {
    name: String,
    scope: String,
    kind: String,
    choices: Vec<String>,
    range: Option<[String; 2]>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Variable {
    name: String,
    kind: String,
    min: i64,
    max: i64,
    initial: i64,
    unit: String,
    comment: Option<String>,
}

// Preserve integer precision when sending metadata to JavaScript.
fn value_text(value: AttributeValue) -> String {
    match value {
        AttributeValue::String(s) => s,
        AttributeValue::Int(n) => n.to_string(),
        AttributeValue::Uint(n) => n.to_string(),
        AttributeValue::Double(n) => n.to_string(),
    }
}

fn number(n: NumericValue) -> String {
    match n {
        NumericValue::Int(n) => n.to_string(),
        NumericValue::Uint(n) => n.to_string(),
        NumericValue::Double(n) => n.to_string(),
    }
}

impl From<AttributeDefinition> for Definition {
    fn from(def: AttributeDefinition) -> Self {
        let (scope, name, ty) = match def {
            AttributeDefinition::Plain(n, t) => ("", n, t),
            AttributeDefinition::Node(n, t) => ("BU_", n, t),
            AttributeDefinition::Message(n, t) => ("BO_", n, t),
            AttributeDefinition::Signal(n, t) => ("SG_", n, t),
            AttributeDefinition::EnvironmentVariable(n, t) => ("EV_", n, t),
        };
        let bounded = |kind, a, b| (kind, Vec::new(), Some([number(a), number(b)]));
        let (kind, choices, range) = match ty {
            AttributeValueType::Int(a, b) => bounded("INT", a, b),
            AttributeValueType::Hex(a, b) => bounded("HEX", a, b),
            AttributeValueType::Float(a, b) => bounded("FLOAT", a, b),
            AttributeValueType::String => ("STRING", Vec::new(), None),
            AttributeValueType::Enum(values) => ("ENUM", values, None),
        };
        Self {
            name,
            scope: scope.into(),
            kind: kind.into(),
            choices,
            range,
        }
    }
}

impl Metadata {
    pub(super) fn new(dbc: Dbc, source: String) -> Self {
        let mut meta = Self {
            source,
            version: dbc.version.0,
            definitions: dbc.attribute_definitions.into_iter().map(Definition::from).collect(),
            defaults: dbc.attribute_defaults.into_iter().map(|a| (a.name, value_text(a.value))).collect(),
            ..Self::default()
        };
        let mut assign = |target, name, value| {
            meta.assignments.entry(target).or_default().insert(name, value_text(value));
        };
        for a in dbc.attribute_values_database {
            assign(String::new(), a.name, a.value);
        }
        for a in dbc.attribute_values_node {
            assign(format!("BU_ {}", a.node_name), a.name, a.value);
        }
        for a in dbc.attribute_values_message {
            assign(format!("BO_ {}", a.message_id.raw()), a.name, a.value);
        }
        for a in dbc.attribute_values_signal {
            assign(format!("SG_ {} {}", a.message_id.raw(), a.signal_name), a.name, a.value);
        }
        for a in dbc.attribute_values_env {
            assign(format!("EV_ {}", a.variable_name), a.name, a.value);
        }
        let mut variable_comments = BTreeMap::new();
        for comment in dbc.comments {
            match comment {
                Comment::Plain { comment } => meta.comments.push(comment),
                Comment::Node { name, comment } => {
                    meta.node_comments.insert(name, comment);
                }
                Comment::EnvVar { name, comment } => {
                    variable_comments.insert(name, comment);
                }
                _ => {}
            }
        }
        for table in dbc.value_tables {
            let entries = table.descriptions.into_iter().map(|v| (v.id.to_string(), v.description)).collect();
            meta.tables.push((table.name, entries));
        }
        for group in dbc.signal_groups {
            meta.groups.push((group.message_id.raw(), group.name, group.signal_names));
        }
        for var in dbc.environment_variables {
            meta.variables.push(Variable {
                comment: variable_comments.remove(&var.name),
                name: var.name,
                kind: format!("{:?}", var.typ),
                min: var.min,
                max: var.max,
                initial: var.initial_value,
                unit: var.unit,
            });
        }
        meta
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dbc_parser::ParsedDbc;

    #[test]
    fn bundled_databases_include_inspectable_examples() {
        for file in [
            "example.dbc",
            "demo/powertrain.dbc",
            "examples/debug/virtual-can.dbc",
            "examples/debug/response-rules.dbc",
        ] {
            let path = format!("{}/../{file}", env!("CARGO_MANIFEST_DIR"));
            let db = ParsedDbc::new(&path).unwrap();
            if file == "example.dbc" || file == "demo/powertrain.dbc" {
                let engine = db.messages[&256].decode_data(&[0x80, 0x25, 128, 0x25, 73, 0, 0, 0]);
                assert_eq!(engine.signals[0].physical, 2400.0);
                assert_eq!(engine.signals[1].physical, 88.0);
                assert_eq!(engine.signals[2].raw, 5);
            }
            let meta = db.metadata;
            assert_eq!(meta.source, std::fs::read_to_string(path).unwrap());
            assert_eq!(meta.version, "1.0");
            assert_eq!(meta.defaults["DisplayPrecision"], "1");
            assert!(meta
                .assignments
                .iter()
                .any(|(target, attrs)| target.starts_with("SG_ ") && attrs.get("DisplayPrecision").is_some_and(|v| v == "0")));
            assert!(!meta.tables.is_empty() && !meta.node_comments.is_empty() && !meta.comments.is_empty());
            if file == "example.dbc" {
                assert_eq!(meta.groups[0].0, 256);
                assert_eq!(meta.variables[0].initial, 75);
                assert_eq!(meta.assignments[""]["BusName"], "Powertrain");
                assert_eq!(meta.assignments["BU_ DASH"]["NodeRole"], "Display");
            }
        }
    }

    #[test]
    fn assignments_keep_extended_identity_and_unrounded_values() {
        let source = "VERSION \"\"\nNS_ :\nBS_:\nBU_:\nBA_DEF_ BO_ \"Code\" HEX 0 18446744073709551615;\nBA_ \"Code\" BO_ 1 0;\nBA_ \"Code\" BO_ 2147483649 9007199254740993;\n";
        let meta = Metadata::new(Dbc::try_from(source).unwrap(), source.into());
        assert_eq!(meta.assignments["BO_ 1"]["Code"], "0");
        assert_eq!(meta.assignments["BO_ 2147483649"]["Code"], "9007199254740993");
        assert_eq!(meta.definitions[0].range.as_ref().unwrap()[1], u64::MAX.to_string());
    }
}
