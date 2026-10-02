// A program with no instructions and an entrypoint that only returns. Deploying this empties
// the code of an existing program, which is what releases the rent that scales with program
// size. The loader still insists the uploaded file is a valid ELF, so it cannot be a zero byte
// file: an ELF error is all that comes back if you try, and the program is left untouched.
#[no_mangle]
pub unsafe extern "C" fn entrypoint(_input: *mut u8) -> u8 {
    0
}
