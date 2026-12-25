-- The contract can have the same address on two networks, so the index also records its network. Databases from before
-- there was a second network belong to Base Sepolia.
ALTER TABLE chain_state ADD COLUMN chain_id INT NOT NULL DEFAULT 84532;
ALTER TABLE chain_state ALTER COLUMN chain_id DROP DEFAULT;
