pub fn size() -> usize {
    let words = include_str!("../crew.example.json");
    words.len()
}
